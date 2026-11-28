# Steady-Peak Rider — Pump.fun Sharpe Sprint

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/gugugagagugugaga313-boop/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-entry/rank.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/gugugagagugugaga313-boop/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-entry/reward.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [Pump.fun Sharpe Sprint](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) on [make.fun](https://make.fun). It trades on a 6-hour pump.fun forward replay and is ranked by hourly Sharpe ratio, not raw PnL — so it is built for steady, controlled gains.

## Strategy

Buy only coins that are already climbing on broad, real buying, stake a tiny fixed amount (0.02 SOL), and get out fast:

- **Entry:** a coin in its early life (8–40 trades seen) that is up 25–100% from its first trade, up 5–50% over its last 20 trades, near its recent high, with at least 5 distinct buyers, positive net inflow, and real SOL reserve growing more than 30% over the window. The creator must not be selling into the climb. One entry per coin, ever.
- **Exits:** bank half at +10%, take profit at +20%, stop loss at −8%, trailing stop once the position is +10% (sell on a 10-point giveback), or a stale exit after 12,000 slots.
- **Risk control:** at most 5 open positions, fixed 0.02 SOL stakes, no shorts, no leverage, no pyramiding. Max drawdown on the dev window was about 1.2%.

## Why this shape

On the dev window most coins pump early and then fall below where they started, so holding loses money. The coins that keep climbing do it in bursts, and a tight stop plus a partial take-profit keeps the equity curve smooth. Small stakes keep one bad coin from denting the curve, and hundreds of small round trips across hundreds of mints clear the guardrail (at least 20 distinct mints with round trips of at least 0.01 SOL) many times over.

## Files

- `main.ts` — the strategy. Runs on Node 22 as `node main.ts` via the harness protocol (`agent-fun/replay/v2`): it reads `hello` / `batch` / `done` lines on stdin and writes one reply per batch.
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored byte for byte.

## Local results (dev window, process driver)

- Hourly Sharpe: about −0.29
- Net PnL: about −0.09 SOL (287 round trips, 287 distinct mints, win rate about 35%)
- Max drawdown: about 1.2%

The dev score is close to breakeven and the strategy is deliberately low-variance: it is designed to survive a new 6-hour window rather than overfit this one. See the stress test in the build notes — the median rebuilt copy is also near breakeven, which is what a Sharpe-ranked final window rewards: consistency over one lucky coin.

## Determinism

Pure function of the `hello` and `batch` stream: no clock, no environment, no randomness, no network. Two executions produce byte-identical action logs.
