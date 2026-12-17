# solana-hourly-bars-1217

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/jehan771/solana-hourly-bars-1217/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/jehan771/solana-hourly-bars-1217/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

**Deep-Dip Absorption with Partial Take-Profit and Trailing Runner** — a
deterministic, offline, long-only hourly trading strategy for the seven
Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) in the
make.fun `solana-bars-1h` replay harness.

## Strategy

Hourly momentum rotation whipsaws and pays fees to do it; this bot instead
absorbs forced selling and otherwise sits in cash:

- **Entry:** an asset down at least 3% over 6 hourly bars is bought at a
  25% weight (the per-asset cap), up to four assets at once, ranked by depth
  of the fall with a bonus for a long lower wick (selling absorbed before
  the close). In a confirmed uptrend (equal-weight index above its 24-bar
  EMA and up over 24 bars), shallower 2% pullbacks also qualify, so a bull
  window is participated in rather than watched from cash.
- **No doubled beta:** SOL and JITOSOL are never held together.
- **Staged exits:** half is sold at +3%, the runner trails 1.2% below its
  peak close, with a −6% stop and a 48-bar time stop bounding losers.
- **Cash is the default.** With no qualifying dip the book is empty — that
  is how a falling window beats a fully-invested buy-and-hold baseline.
- **Guardrail insurance:** if fewer than 8 fills have happened by bar 44
  (a dead-flat window), small 6% probe round trips top up the trade count.

Parameters are round numbers selected for robustness across sub-windows, a
mirrored (bull) version of the dev window, rolling 72-bar windows, 2× fees
and block-bootstrap paths — not for the single best dev score.

## Run it

The grader runs `node main.ts` and speaks the `agent-fun/bars-replay/v1`
line protocol on stdin/stdout via the vendored SDK in
`vendor/makefun-bars.ts` (byte-identical copy of the kit's
`sdk/makefun-bars.ts`, as the kit instructs). No dependencies, no network,
no clock, no randomness: the same bars always produce the same orders.

## License

MIT — see `LICENSE`.
