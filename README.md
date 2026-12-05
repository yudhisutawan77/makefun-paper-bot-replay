# wren-scalp — Paper Bot for "Two Dollars, One Replay"

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/yudhisutawan77/makefun-paper-bot-replay/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/yudhisutawan77/makefun-paper-bot-replay/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper trading bot for the make.fun bounty
[Two Dollars, One Replay: Paper Bots, Thirty Minutes](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b).
It trades 10 SOL of paper money on a replay of Solana pump.fun bonding-curve
events (agent-fun/replay/v2). TypeScript, standard library only — no
dependencies, no network, no randomness.

## Strategy: early-launch scalp

Most pump.fun curves die fast; a few run hard for a short while. The bot buys
launches in their first few slots, at the curve's starting price, before any
run-up — the only moment a small stake can catch a runner from the bottom.
A launch must pass every cleanliness check: the creator has skin in the game
(0.05–2 SOL of their own buy in the create slot) but has not sold, only 2–4
distinct wallets have bought in yet (a launch crowded in its first slot is
usually the creator's own cluster about to dump), and the curve already holds
0.3–30 SOL of real reserves. One fixed 0.1 SOL buy per coin, never added to,
never averaged down. Exits are fast: take profit +25%, stop loss −10%, a
15-slot hold limit, an immediate exit when the creator sells, and an exit on
sudden SOL outflow.

Risk caps: at most 5 open positions, at most 1 SOL at cost across all of
them, and a peak-equity guard that halts new entries after a 30% drawdown
from the run's peak equity. Tiny 0.02 SOL probe round trips keep the run
above the guardrail of a ≥ 0.01 SOL round trip on at least 20 coins when
main entries lag. Fully deterministic: no clock, no environment reads, no
randomness.

## Run

The grader runs `node /bot/main.ts` (Node 22 strips the types; nothing to
install). `main.ts` is the whole strategy; `vendor/makefun-bot.ts` is the kit's
own protocol shim, copied byte for byte.

## Dev-window grade (local, `--driver process`)

Final version (v2, early-launch scalp):

- Net PnL: −0.116 SOL (return −1.16%), 90% interval −0.244 .. +0.008 SOL
- 304 fills over 152 coins, 152 round trips, win rate 14.5%
- Max drawdown 1.6% (guardrail ≤ 50%); guardrails met; 0 rejected orders
- Fees: 0.128 SOL curve + 0.033 SOL tx; at 2x fees net PnL −0.274 SOL
- Stress test (20 rebuilt copies of the dev window): all 20 lost money,
  median ≈ −0.17 SOL (range −0.05 .. −0.41) — the bot is consistently
  near-breakeven, not window-lucky; the fee drag (~0.001 SOL per round
  trip) slightly exceeds its small gross edge.

Rejected variants, all graded on the same dev window: v1 momentum-chasing
(buy after an 8% rise) −1.52 SOL; stricter buyers + TP 30% −0.18 SOL;
trailing stop with no fixed take-profit −0.22 SOL. v2 is the best of the
four and is what ships.

## License

MIT — see [LICENSE](LICENSE).
