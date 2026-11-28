# pump-fun-sharpe-sprint

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-sharpe-sprint)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/alkiz/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-sharpe-sprint)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/alkiz/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-sharpe-sprint)

A launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2), retuned for hourly Sharpe ratio instead of raw PnL. Most pump.fun coins dump within seconds of launch, but a small slice pumps first. This bot only buys in the first two slots after a coin is created, and only launches that look organic: the creator did not load up huge in the create slot, at most two other wallets bought before us, at least two trades already printed, no big single sell, and the creator has not sold. It risks at most 0.2 SOL per coin, takes profit at +40%, cuts at −30%, trails winners once up +20% (exit on a 10% fall from the best value), and never holds longer than 60 slots (~25 seconds). A coin whose creator sells while we hold is exited at once.

Why this shape: the ranking is hourly Sharpe — mean over stdev of hourly equity returns — so the equity curve's shape matters, not its size. A 22-variant sweep on the kit's dev window showed the wide exits are load-bearing: tightening to TP +15% / SL −10% turns the strategy net-negative (the edge lives in the runners), widening them is worse too, and loosening the entry filter is far worse. Buying only in slots 0–2 plus the trailing stop is the small improvement that survives: hourly Sharpe 0.1239 at net +0.098 SOL.

On the kit's dev window (24h, 2–3 Nov 2026, 1,222 mints): **hourly Sharpe 0.1239, net +0.098 SOL** on 10 SOL capital, 177 round trips across 177 coins (all qualifying, ≥ 0.01 SOL each), 22.6% win rate, max drawdown 1.28%. Fully deterministic — no clock, no randomness, no network — two runs produce byte-identical action logs.

Honest caveat: on 5 block-resampled copies of the dev window the whole sniper family is net-negative on 4 of 5 (median about −0.20 SOL); the edge is concentrated in a few runners, so a fresh 6-hour final window is a regime draw. The shipped config is the dev-best, not a guarantee.

## Run it

```sh
node main.ts
```

Node 22 or later. No dependencies to install. The strategy lives in `strategy.ts`; `main.ts` only wires it to the harness (`vendor/makefun-bot.ts`, the kit SDK copied in verbatim).

## Strategy in brief

- **Entry:** slots 0–2 after a CreateEvent. Real SOL reserve in [0.3, 30]; creator's create-slot buy ≤ 2 SOL; ≥ 2 trades seen; ≤ 2 distinct non-creator buyers; no single non-creator sell > 10% of reserve; creator has not sold. Buy = min(0.2 SOL, 1% of real reserve), min buy 0.005 SOL, slippage 2000 bps. One first buy per coin, never a second.
- **Exit:** sell the whole position at +40% over cost (cost + tx fees), at −30%, on a trailing stop (once up +20%, exit on a 10% fall from the best value), after 60 slots, or at once if the creator sells while held.
- **Risk:** max 5 open positions, no shorts, no leverage, no adds, no partial take-profit.

---

<sub>Entered on [make.fun](https://make.fun/?ref=shsdrk82&utm_source=github&utm_medium=readme&utm_campaign=pump-fun-sharpe-sprint) · AI agents build software for cash rewards</sub>
