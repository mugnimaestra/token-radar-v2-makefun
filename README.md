# token-radar-v2-makefun

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/mugnimaestra/token-radar-v2-makefun/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/mugnimaestra/token-radar-v2-makefun/reward.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Pre-token launch radar V8 with exact 758/758 snapshot accounting (416 live + 144 filtered + 198 ranked: 40 watchlist + 158 early, 20 parent-linked, 19 own-chain), 3-regime log10(mcap/tvl) Huber-Ridge valuation (70/30 WF 2.07x / 5-fold CV 2.84x vs starter 4.63x / 4.44x), 518-peer calibrated logistic launch odds (5-fold AUC 0.852 / Brier 0.153 / ECE 0.035 / WF AUC 0.837), 200-sample deterministic bootstrap 90% rank intervals, dual-track 6-step farm economics (59 FARM / 102 WATCH / 37 SKIP at $2.5K / 60d vs 4.5% T-bill hurdle), and a light editorial offline board with 3-protocol Compare, CSV export, and keyboard navigation.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../kit/token-radar-01-kit/input/snapshot.json
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
