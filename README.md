# Emberline — a guarded dip-buying bot for the Pump.fun 6H Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=makefun&utm_medium=badge&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/zelucian/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=makefun&utm_medium=badge&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/zelucian/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=makefun&utm_medium=badge&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`agent-fun/replay/v2`): 10 SOL of paper capital, at most 5 open positions,
orders capped at 100 bps of a coin's real SOL reserve, ranked by net PnL
after every fee, with a guardrail of at least 20 coins round-tripped at
0.01 SOL or more and maximum drawdown of 50%.

## Strategy

**Entry gate — demand must already be proven.** A coin is only bought when
all of these hold at decision time:

- real SOL reserve at least 4 SOL (so the order cap still allows a
  meaningful ticket), at least 10 trades and 6 distinct buyers seen;
- age between 20 seconds and 20 minutes (skip the sniper scrum and the
  stale), with a trade in the last 15 seconds;
- the dip shape: price 20%–55% below its seen peak but stabilising (no
  worse than −5% versus ~45 seconds ago, no more than +100% either);
- at least 0.8 SOL of flow in the last 90 seconds, at least 60% of it buys,
  and no single sell larger than 30% of that flow (one whale leaving = pass).

Why dips: on the dev window, split into four 6-hour slices with a local
replay simulator, chasing fresh momentum lost about 1.1 SOL in total while
the dip shape was roughly breakeven (−0.36 SOL across the four slices in
simulation, best of every shape tried) — pump.fun momentum mostly pays the
fees of the people selling into it. Momentum entries (+10% to +100% over
~45 s, within 12% of peak, ≥55% buy share) exist only as a filler the
pacing governor unlocks when round trips fall behind the schedule needed
to reach 22 by hour five; the governor also relaxes the dip buy-share to
55% and the reserve floor in two steps. Candidates are ranked by a score
mixing shape, rise, buy share, reserve depth and trade rate; fresh coins
are preferred until the 20-coin guardrail is banked.

**Sizing — ruin is not on the menu.** Base ticket 0.45 SOL, scaled
0.7×–1.3× by conviction, hard-capped at 0.65 SOL per coin, at 0.9% of the
coin's real reserve (inside the harness's 1% order cap), at 25% of cash,
and with total committed exposure never above 35% of capital. Tickets below
0.025 SOL are skipped. If cash falls below 88% of starting capital, tickets
shrink to 60%.

**Exits — cut fast, let winners run.**

- stop-loss at −10% versus entry (fees included in entry cost);
- bank half the position at +20%;
- trailing exit once +20% has been seen: out on a 15% give-back from peak;
- stale exit after 5 minutes without at least +10% progress, hard exit at
  25 minutes regardless;
- no new buys after 5h35m of the 6-hour window, everything force-sold at
  5h50m. A 10-minute cooldown follows every exit.

Slippage limits: 600 bps on buys, 1000 bps on ordinary sells, 1500 bps on
stop-losses, 2000 bps on the final flatten — exits are meant to happen.

**Robustness.** The bot is one self-contained `main.ts` (Node 22, zero
imports). Every message is handled defensively: malformed lines, missing
fields and unknown types are ignored, a bad batch is sat out rather than
crashing the run, and pending orders time out so a lost fill can never wedge
a slot or an exit. It is fully deterministic — no clock, no randomness;
decisions depend only on the messages received, with mint-address
tie-breaks. Time comes from event block times only (a slot-derived clock
was tried and removed: dev data runs ~0.21 s of block time per slot, so the
usual 400 ms/slot estimate aged every coin out of the gate).

## Run

The harness speaks newline-delimited JSON on stdin/stdout (`hello`, then
`batch` messages answered with `reply` orders, then `done`):

```sh
node main.ts
```

Grade it on the dev kit exactly as the server does:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker --bundle <transcripts.tar.gz>
```

## License

MIT — see [LICENSE](LICENSE).
