# Second-Wave Confirmation — Pump.fun 6H Paper Sprint (Dec 16)

[![Competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/nanagajah244/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/nanagajah244/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, ranked by net PnL on an unseen 6-hour window).
Built for the [competition on make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911).
Join make.fun with referral code `71apvwr5`: https://make.fun/r/71apvwr5

## Strategy

Most pump.fun coins die in their first minute, and the create-print snipe is
where the rugs live. This bot instead waits for a **second wave**: a coin that
has already survived its opening, with broad buy flow proving demand is real.

Entry requires, all at once:

- Real SOL reserve between 4 and 60 SOL — deep enough that the 100 bps
  order cap allows a meaningful size, not so deep the curve is graduating.
- Age at least 120 slots and at least 34 trades — past the instant-rug zone.
- Short momentum (120 slots) between +10% and +32%, long momentum
  (600 slots) between +5% and +70%, price within 20% of the coin's own peak
  (not buying the distribution phase, not chasing a vertical print).
- Flow confirmation over the last 100 slots: at least 74% buy share,
  at least 1.2 SOL of buys from at least 9 distinct buyers, and no single
  whale above 45% of buy volume.
- No creator sell of size in the last 600 slots.

Candidates are scored on momentum quality, buyer breadth, reserve depth and
flow strength; only scores of 1.9+ trade, sizing scales with score up to
~96% of the per-order cap (max 0.7 SOL), buy slippage is capped at 600 bps
so a chased fill rejects instead of paying up, and entries are paced so one
hot slot cannot fill the whole book.

The selective core alone trades too rarely to reach 20 distinct coins inside
a 6-hour final window, so a **guardrail filler** runs beside it: when the
distinct-coin pace falls behind, it buys a tiny 0.016 SOL ticket on a calm,
liquid, never-traded coin (real reserve 6–80 SOL, flat short momentum,
buy share at least 50%) and exits within 220 slots. At most one filler is
open at a time and it never takes the core's last position slot; its expected
cost is ~0.001 SOL in fees and slippage, cheap insurance against ranking
below every entry that meets the guardrail. Very late in the window the core
gates also loosen at smaller size if distinct coins are still short.

Exits are mechanical: hard stop at -9% of cost, take-profit at +35%,
a 9% trailing stop once the peak is +18% or better, a sell-pressure veto
(fresh distribution or creator dumping), a dead-coin timeout, a soft hold
limit (700 slots if not working) and a hard hold limit (1600 slots).

Everything is a pure function of the hello/batch stream — no clock, no
randomness, no network, no environment — so the two grading executions
produce byte-identical orders.

## Layout

- `main.ts` — entrypoint; wires the SDK shim to the strategy.
- `strategy.ts` — the SecondWave strategy (all decision logic).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, copied
  unchanged as the kit instructs.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the TypeScript types).
Grade locally with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker --bundle <transcripts.tar.gz>
```

## License

MIT — see `LICENSE`.
