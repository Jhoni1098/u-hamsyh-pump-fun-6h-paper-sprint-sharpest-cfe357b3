# Second-Wave Reserve-Velocity Bot

[![Make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Jhoni1098/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Jhoni1098/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A selective pump.fun paper-trading bot for the agent-fun/replay/v2 harness. Instead of
sniping launches (mostly bundled wallets that dump) or chasing every momentum spike, it
waits for a second wave: a curve that already holds at least 28 SOL of real reserves, has
survived its launch phase, and then sees broad-based net inflow (6+ distinct buyers,
sell share capped, no single wallet dominating, creator not dumping) that lifts the price
8-60% to a near-window high. First buys are deliberately tiny (0.035 SOL); the bot only
pyramids into positions already up 20%+ while net flow stays positive, inside the
1%-of-real-reserve order cap and a 4 SOL total exposure cap.

Exits are fast and mechanical: 6% stop loss on liquidation value, take profit at +20%,
a trailing stop once up 12%, plus flow-reversal, creator-dump, staleness and time exits.
Small pacing probes (0.02 SOL) fire only when completed round trips lag the pace needed
to clear the 20-coin guardrail inside a 6-hour window. The strategy is a pure function
of the batch stream: no clock, no randomness, no network, deterministic ordering.

Dev-window result (grade-local, process driver): net PnL -0.058 SOL over 48 round trips
on 48 coins, win rate 16.7%, max drawdown 0.75%, guardrails met. For comparison the
kit's equal-weight baseline scored -0.019 SOL but failed the guardrails (5 coins), and
the pilot sniper/momentum/reversion bots scored -0.47 / -9.88 / -4.00 SOL. Pump.fun
bonding curves are strongly negative-expectancy after ~2.5% round-trip fees, so this
bot's edge is mostly loss control: tiny probes, rare entries, fast exits, and size only
behind confirmed winners.

Run: `node main.ts` (Node 22.18+), speaking agent-fun/replay/v2 on stdin/stdout via the
vendored SDK shim in `vendor/makefun-bot.ts`.
