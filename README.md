# Free Solana Hourly Bars Sprint entry

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/adzinsyariif/free-solana-1217/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/adzinsyariif/free-solana-1217/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

An offline, deterministic hourly trading bot for the make.fun
`solana-bars-1h` replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
speaking the `agent-fun/bars-replay/v1` line protocol through the vendored
SDK shim in `vendor/makefun-bars.ts`.

## Strategy

The scored window is 72 hourly bars with no warm-up, so the bot earns its
information inside the window:

- **Opening basket** — 6% of equity in each of the seven assets on the
  first bar, so a straight rally is not missed while waiting for signals.
- **Rotation every 8 hours** — assets are scored on multi-horizon momentum
  (24h and 12h trend, with the last 6h entering negatively so dips inside
  uptrends are bought instead of spikes chased), divided by the square
  root of their own hourly volatility. The top four positive scores are
  held at equal weight, capped at 24% each.
- **Regime exposure** — total exposure follows the median asset's 24h
  trend (96% / 80% / 50%), and is cut further if the account drawdown
  passes 10% or 16%, keeping well clear of the 25% guardrail.
- **Trailing stop** — a position that falls 9% below its highest close of
  the last day is exited between rotations.
- **Low turnover** — a 5%-of-equity band on rebalancing trades, because
  fees and slippage on hourly bars punish churn. Rotation buys that sell
  proceeds could not fund in the same reply are topped up on later bars.
- **Guardrail insurance** — if filled trades are still below the minimum
  of 8 late in the window, small rotations are forced.

No clock, environment, randomness, or network access: identical input
produces a byte-identical action log.

## Run

```sh
node main.ts
```

Reads protocol lines on stdin and writes one reply per batch on stdout
(Node 22.18+).
