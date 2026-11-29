[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/xeraaGH/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/xeraaGH/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

# Dip-Tempo — a 1-minute cbBTC tranche scalper

A trading bot for the make.fun bounty [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261129-1500). It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting from $1,000 of paper money, and speaks the `agent-fun/bars-replay/v1` protocol (`main.ts`, Node 22, standard library only).

## Strategy

One-minute cbBTC is quiet (typical |move| ~6 bps, ~30% of bars flat) with slow
multi-hour drifts and occasional sharp bursts, while every round trip costs ~15 bps
at minimum size — so a plain momentum scalper loses. This bot works in $100
tranches (the minimum buy) around a trend-set target position:

- **Target:** $750 of BTC in an uptrend (EMA 13 above EMA 30), $550 with no trend,
  $100 in a downtrend. The position rides the drift; the tranches do the trading.
- **Signal buys:** price dips 3+ bps below its 5-bar EMA (10+ bps in a downtrend,
  where sharp drops mean-revert). **Signal sells:** price rises 6+ bps above it.
  One $100 tranche per signal, at most one trade every 2 bars.
- **Pace guard:** the race needs at least 20 trades per 240 bars, and quiet
  stretches produce almost no signals. The bot counts its own trades against
  elapsed bars and, when behind a pace of one trade per 9 bars, trades a $100
  tranche back toward its target — buying only at or below the EMA, selling only
  at or above it. That keeps the trade count up in any regime for ~$0.15 per
  round trip.

## Local dev-window results

Graded locally on the frozen 24-hour dev window (1,440 bars) with the exact
harness fill model (fee 4 bps, slippage 2 bps, constant-product impact, fills at
the next bar's open):

| Metric | Value |
|---|---|
| Net PnL | **+$2.37** (2,365,525 micro-USDC) |
| Return | +0.24% |
| Trades | 181 (30.2 per 240 bars) |
| Max drawdown | 1.45% |
| Net PnL at 2x fees | −$5.35 |
| Per-6h-block PnL | −$3.67 / −$3.36 / −$2.74 / +$13.10 |

Two runs over the full dev window produce byte-identical action logs
(deterministic: no clock, no network, no randomness). The worst rolling 240-bar
stretch still holds 21 trades, above the 20-trade guardrail.

## Run it

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

## Bounty

Built for the make.fun bounty [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261129-1500).
