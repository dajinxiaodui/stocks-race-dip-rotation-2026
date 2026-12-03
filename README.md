# stocks-race-dip-rotation-2026

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dajinxiaodui/stocks-race-dip-rotation-2026/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dajinxiaodui/stocks-race-dip-rotation-2026/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A tokenized-stock trading bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty. It trades NVDAX, QQQX, SPYX and TSLAX against USDC on 1-minute on-chain bars, starting with $1,000 of paper money. One idea, kept deliberately slow: on 1-minute bars the tape is mostly noise and every round trip costs about 30-40 bps in fees, slippage and pool impact, so the bot only holds assets with a genuine four-hour uptrend and otherwise sits in cash. A slow core rotates hourly into the three assets with the best trailing 240-bar return (25% of equity each, only when that return is positive). A small satellite sleeve (10% of equity) buys a fresh dip — price crossing below its 30-bar EMA by 40 bps while the 240-bar trend is still up — and exits on recovery to the EMA, an 80 bps gain, a 120 bps stop, or after 120 bars, with a 60-bar cooldown so a stopped-out dip is never rebought immediately. Deterministic: integer money, float signals from bar closes only, no clock, no network, no randomness. TypeScript, standard library only (plus the kit's vendored bars shim under `vendor/`).

Local grade on the kit's frozen dev window with the kit's own grader (`grade-local`, process driver): net PnL **+$7.70**, return +0.77%, 27 trades, maximum drawdown 0.77%, fees $4.13 — dev gate passed (PnL above $0) and guardrails met (20+ trades, drawdown under 25%). Two executions reproduced byte for byte (action log `d1cfa9336f0230ab2b1f15f30fbd5e2c2d3bafdbcb171282540a34b58669164c`).

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=qtgxrqfw&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
