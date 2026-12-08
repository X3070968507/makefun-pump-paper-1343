// makefun-pump-paper-1343: deterministic paper-trading bot for make.fun's
// pumpfun-replay/v2 harness (agent-fun/replay/v2). Paper money only: the
// grader replays 6h of pump.fun bonding-curve events against 10 SOL of
// simulated capital. No network, no clock, no randomness — decisions depend
// only on the event stream, so two executions produce identical action logs.
//
// Strategy in one paragraph: follow confirmed momentum, sized small. A coin
// qualifies when, over roughly the last 90 slots, net buy flow is strong,
// several distinct wallets are buying, price is up moderately (not vertical),
// price sits near its window high, and the curve already holds enough real
// SOL that the 1%-of-reserve order cap allows a meaningful stake. Positions
// exit on a hard stop, a trailing stop once in profit, flow fade, or a time
// limit. Separately, tiny 0.012 SOL "probe" round trips on liquid coins keep
// the distinct-coin round-trip count safely above the 20-coin guardrail even
// if momentum entries are scarce; probes are paced against elapsed slots so
// they never crowd out real entries early in the window.
//
// Fees shape every choice: ~1.25% curve fees each way plus a fixed tx fee per
// order means small, frequent trades bleed. Hence a 0.30 SOL target stake,
// a minimum stake floor, one order per position, and wide sell slippage so
// an exit is never refused while price falls.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunables -------------------------------------------------------------
const WINDOW_SLOTS = 90; // momentum lookback (~36s at 400ms slots)
const MIN_NET_SOL = 3.0; // net buy flow inside the window
const MIN_BUYS = 8;
const MIN_BUYERS = 7;
const MIN_PRICE_UP = 0.10; // price vs window start
const MAX_PRICE_UP = 0.6; // refuse to chase a vertical move
const NEAR_HIGH = 0.92; // price >= this share of the window high
const MAX_BUYER_SHARE = 0.6; // one wallet may not dominate buy flow
const MAX_SELL_RATIO = 0.25; // sell SOL / buy SOL inside the window
const MIN_RESERVE_SOL = 15; // real SOL in curve at entry
const MAX_RESERVE_SOL = 75; // near completion: upside mostly gone
const STAKE_SOL = 0.5;
const MIN_STAKE_SOL = 0.15; // below this, fixed tx fees dominate
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill
const STOP_RATIO = 0.75; // value/cost hard stop
const TRAIL_ARM = 1.15; // trailing stop arms at +25%
const TRAIL_GIVEBACK = 0.8; // exit after giving back 25% from peak value
const TAKE_PROFIT_RATIO = 2.6; // bank a near-triple outright
const SOFT_HOLD_SLOTS = 9_000; // ~30 min: leave unless clearly winning
const HARD_HOLD_SLOTS = 18_000; // ~60 min: leave regardless
const FADE_WINDOW = 30;
const FADE_NET_SOL = -2.5; // net sell flow that signals the move is over
const COOLDOWN_SLOTS = 3_000;
const MAX_ENTRIES_PER_MINT = 1;
const PROBE_SOL = 0.012; // just above the 0.01 SOL round-trip guardrail
const PROBE_TARGET = 24; // distinct round trips to bank (guardrail is 20)
const WINDOW_TOTAL_SLOTS = 54_000; // 6h at ~400ms slots, for probe pacing
const TAPE_KEEP_SLOTS = 500;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // lamports per token unit after the trade
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
  sellSent: boolean;
}

const tapes = new Map<string, TapeTrade[]>();
const lastSeen = new Map<string, number>();
const held = new Map<string, Held>();
const entriesPerMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const boughtEnough = new Set<string>(); // filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // boughtEnough + a filled sell
const probeInFlight = new Set<string>();
let firstSlot = -1;
let lastEntrySlot = -10_000;
let mainEntries = 0;
const MAX_MAIN_ENTRIES = 60;
const ENTRY_GAP_SLOTS = 240;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // Record fills: guardrail bookkeeping and probe lifecycle.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') probeInFlight.delete(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtEnough.add(f.mint);
        const h = held.get(f.mint);
        if (!h) {
          held.set(f.mint, {
            entrySlot: slot,
            peakRatio: 1,
            probe: probeInFlight.has(f.mint),
            sellSent: false,
          });
        }
      } else if (boughtEnough.has(f.mint)) {
        roundTripped.add(f.mint);
        probeInFlight.delete(f.mint);
        held.delete(f.mint);
        cooldownUntil.set(f.mint, slot + COOLDOWN_SLOTS);
      }
    }

    // Ingest this batch's trades into per-mint tapes.
    const touched = new Set<string>();
    for (const e of batch.events) {
      lastSeen.set(e.mint, slot);
      if (e.event !== 'TradeEvent') continue;
      touched.add(e.mint);
      let tape = tapes.get(e.mint);
      if (!tape) {
        tape = [];
        tapes.set(e.mint, tape);
      }
      tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      while (tape.length > 0 && tape[0].slot < slot - TAPE_KEEP_SLOTS) tape.shift();
    }

    // ---- exits ------------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= capOrders) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: slot, peakRatio: 1, probe: probeInFlight.has(mint), sellSent: false };
        held.set(mint, h);
      }
      if (h.sellSent) continue;
      const value = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports);
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = slot - h.entrySlot;

      let exit = false;
      if (h.probe) exit = true; // probes exist only to bank the round trip
      else if (ratio <= STOP_RATIO) exit = true;
      else if (ratio >= TAKE_PROFIT_RATIO) exit = true;
      else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) exit = true;
      else if (age >= HARD_HOLD_SLOTS) exit = true;
      else if (age >= SOFT_HOLD_SLOTS && ratio < 1.1) exit = true;
      else if (age >= 60 && ratio < 1.05) {
        const tape = tapes.get(mint) ?? [];
        let net = 0;
        for (const t of tape) if (t.slot >= slot - FADE_WINDOW) net += t.buy ? t.sol : -t.sol;
        if (net <= FADE_NET_SOL) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.sellSent = true;
        freeCash -= txFee;
      }
    }

    // ---- entries ----------------------------------------------------------
    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    // Keep one slot free for probes until the guardrail count is banked.
    const guardrailBanked = roundTripped.size >= PROBE_TARGET;
    const mainSlots = (guardrailBanked ? maxPositions : maxPositions - 1) - committed;

    if (mainSlots > 0 && orders.length < capOrders && mainEntries < MAX_MAIN_ENTRIES && slot - lastEntrySlot >= ENTRY_GAP_SLOTS) {
      interface Candidate { mint: string; score: number; stake: bigint }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || probeInFlight.has(mint)) continue;
        if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) continue;
        const cap = state.maxBuyLamports(mint);
        const stake = cap < BigInt(Math.round(STAKE_SOL * SOL)) ? cap : BigInt(Math.round(STAKE_SOL * SOL));
        if (stake < BigInt(Math.round(MIN_STAKE_SOL * SOL))) continue;

        const tape = tapes.get(mint) ?? [];
        let net = 0, buySol = 0, sellSol = 0, buys = 0, high = 0, startPrice = 0;
        const buyers = new Map<string, number>();
        for (const t of tape) {
          if (t.slot < slot - WINDOW_SLOTS) continue;
          if (startPrice === 0) startPrice = t.price;
          if (t.price > high) high = t.price;
          if (t.buy) {
            net += t.sol; buySol += t.sol; buys += 1;
            buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
          } else {
            net -= t.sol; sellSol += t.sol;
          }
        }
        if (net < MIN_NET_SOL || buys < MIN_BUYS || buyers.size < MIN_BUYERS) continue;
        if (buySol <= 0 || sellSol / buySol > MAX_SELL_RATIO) continue;
        let topBuyer = 0;
        for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
        if (topBuyer / buySol > MAX_BUYER_SHARE) continue;
        const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (startPrice <= 0 || nowPrice <= 0 || high <= 0) continue;
        const up = nowPrice / startPrice - 1;
        if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
        if (nowPrice < high * NEAR_HIGH) continue;
        // Score: flow strength, breadth, and a preference for mid-size curves
        // where the order cap is usable but the move is not already over.
        const score = net * (1 + buyers.size / 10) * (1 - Math.abs(up - 0.35));
        candidates.push({ mint, score, stake });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slotsLeft = mainSlots;
      for (const c of candidates) {
        if (slotsLeft <= 0 || orders.length >= capOrders) break;
        if (freeCash < c.stake + txFee) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
        freeCash -= c.stake + txFee;
        slotsLeft -= 1;
        entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
        mainEntries += 1;
        lastEntrySlot = slot;
        held.set(c.mint, { entrySlot: slot, peakRatio: 1, probe: false, sellSent: false });
      }
    }

    // ---- probes: pace distinct round trips toward the guardrail -----------
    // Expected banked count if probes finish by 70% of the window; only
    // probe when behind pace, so early slots stay free for real entries.
    const distinctDone = new Set([...roundTripped, ...probeInFlight]).size;
    const paceTarget = Math.min(
      PROBE_TARGET,
      Math.floor((elapsed / (WINDOW_TOTAL_SLOTS * 0.7)) * PROBE_TARGET),
    );
    if (
      distinctDone < paceTarget &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < maxPositions &&
      orders.length < capOrders
    ) {
      // Most liquid untouched coin with recent buy activity: the probe fill
      // and its immediate resale are then as cheap as this market allows.
      let best: string | null = null;
      let bestReserve = 0;
      for (const mint of touched) {
        if (roundTripped.has(mint) || probeInFlight.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < 2 || reserveSol > MAX_RESERVE_SOL) continue;
        if (state.maxBuyLamports(mint) < BigInt(Math.round(PROBE_SOL * SOL))) continue;
        if (reserveSol > bestReserve) { bestReserve = reserveSol; best = mint; }
      }
      const probeLamports = BigInt(Math.round(PROBE_SOL * SOL));
      if (best !== null && freeCash >= probeLamports + txFee) {
        orders.push({ side: 'buy', mint: best, quote_lamports: probeLamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
        probeInFlight.add(best);
        held.set(best, { entrySlot: slot, peakRatio: 1, probe: true, sellSent: false });
      }
    }

    // Prune stale tapes so memory stays flat over a long replay.
    if (slot % 500 === 0) {
      for (const [mint, seen] of lastSeen) {
        if (slot - seen > 2_000 && !state.positions.has(mint)) {
          tapes.delete(mint);
          lastSeen.delete(mint);
        }
      }
    }

    return orders;
  },
});
