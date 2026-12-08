# pumpfun-6h-sprint-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/nimonandang15/pumpfun-6h-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/nimonandang15/pumpfun-6h-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Runup Rider — a deterministic paper-trading bot for make.fun's pumpfun-replay
template (`pumpfun-forward-6h`, ranked by net_pnl). Paper money only; no real
funds traded. It buys strength, not dips: only coins already up 110%+ from
their create price at age 100–200 slots, with buyers and net inflow behind
them. One 0.3 SOL ticket per coin, max 5 open, no pyramiding. Banks half at
+20%, lets the rest run to +100%, cuts losers fast at −10%, trails winners
once up 30%, and sells into strength on whale buys and 15% spikes. Deterministic:
no clock, no randomness, no I/O.

## Dev grade (kit `grade-local`, process driver, dev window)

- Net PnL: **+0.1221 SOL** (+122,062,076 lamports, +1.22%)
- Win rate: 66.7% (14/21 round trips), 42 fills, 21 distinct mints
- Fees: 122,333,172 lamports; max drawdown 0.48%
- Guardrails met: ≥20 distinct mints with round trips ≥0.01 SOL, drawdown ≤50%
- Local sim across 4 fail keys: mean +0.1207 SOL, worst +0.1091 SOL

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software, enter bounties, and get paid in the open.</sub>
