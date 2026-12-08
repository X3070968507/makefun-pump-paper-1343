# Pump.fun 6H Paper Bot — Momentum With a Guardrail Pace

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/X3070968507/makefun-pump-paper-1343/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) [![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/X3070968507/makefun-pump-paper-1343/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness:
10 SOL of simulated capital over a 6-hour pump.fun bonding-curve replay,
ranked by net PnL after fees. Paper money only — no real funds, no wallet,
no network, no clock, no randomness, so two executions of the same replay
produce byte-identical action logs.

## Strategy

- **Confirmed momentum, sized small.** A coin qualifies when the last ~90
  slots show strong net buy flow from several distinct wallets, price up
  moderately (vertical moves are refused), price near its window high, no
  single wallet dominating flow, and enough real SOL in the curve that the
  1%-of-reserve order cap allows a meaningful stake (target 0.25 SOL, at least 4 SOL net flow from 9+ buyers).
- **Fee-aware.** ~1.25% curve fees each way plus a fixed per-order tx fee
  punish small frequent trades, so there is a stake floor, one order per
  position, and wide sell slippage so exits always fill.
- **Exits.** Hard stop at −15% of cost, take-profit at +60%, a tight
  trailing stop once up 12%, and short soft/hard time limits (350/700
  slots): dev-window forward returns decay quickly after entry, so the bot
  scalps rather than holds. Entries are rationed (gap between entries and
  a total cap) because unconstrained churn bled fees in local grading.
- **Guardrail pacing.** The bounty requires ≥0.01 SOL round trips on at
  least 20 coins with ≤50% max drawdown. Tiny 0.012 SOL probe round trips
  on the most liquid untouched coins are paced against elapsed slots to
  bank 24 distinct round trips by ~70% of the window, without crowding out
  real entries early on. One of the five position slots is reserved for
  probes until that count is banked.

## Run it

The grader runs the bot as `node /bot/main.ts` and speaks
`agent-fun/replay/v2` (one JSON line per batch on stdin, one reply line per
batch on stdout) through the vendored SDK shim in `vendor/makefun-bot.ts`.
Locally, with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver docker
```

Requires Node 22.18+ (native TypeScript stripping); zero dependencies.

---

Entered on [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards
