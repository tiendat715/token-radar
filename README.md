[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/tiendat715/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/tiendat715/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# TOKEN RADAR

TOKEN RADAR is a zero-dependency Node 22 program that reads a sealed
DefiLlama snapshot, finds protocols that record no token and are not
wrapped, staked or bridged representations of a traded asset, and ranks
them by implied launch value. Each ranked row carries an estimated
community pool and a concrete farm plan, so a reader can see both what a
launch might be worth and what to do before it happens.

Valuation uses the snapshot's own tokenised peers: for every category the
program takes the median market-cap to TVL multiple, shrinks thin
categories toward the global median, applies the result to TVL, and
adjusts by seven-day TVL momentum clamped to a sensible band. The
snapshot's own watchlist is always included in full.

## Run

```sh
node --experimental-strip-types main.ts
```

Inputs are searched in a fixed order (SNAPSHOT_PATH, MAKEFUN_INPUT_DIR,
./input, ./snapshot.json, ./data, ../snapshot.json, /input, and a local
dev-data copy). Outputs land in MAKEFUN_OUTPUT_DIR or the current
directory: board.json, a self-contained dashboard under dashboard/,
three deterministic screenshots under screenshots/, and dossier.json
built with the vendored make.fun dossier library.

## Bounty

Built for the make.fun token-radar-01 bounty:
https://make.fun/bounty/token-radar-01

## License

MIT — see LICENSE.
