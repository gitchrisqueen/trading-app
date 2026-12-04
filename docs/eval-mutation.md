# Mutation testing on the rule modules

Mutation testing checks the tests, not the code. [Stryker](https://stryker-mutator.io) makes small changes to a source file one at a time (a `<` turned into `<=`, a `+` into a `-`, a condition forced to `true`). Each change is a mutant. A mutant is killed when a test fails on it, and survives when every test still passes. The score is `(killed + timeout) / (killed + timeout + survived + no coverage)`. A surviving mutant is a behaviour the tests do not pin.

This is task E06f of [the strategy alignment plan](plans/strategy-alignment-plan.md). The target is a score of 70% or more on each rule module under `src/engine/`: candles, zones, freshness, curve, trend, matrix, oddsenhancers, sizing, exits and tradeplan.

CI does not run it. It takes hours for all modules, so it is a measurement made by hand, and the scores below are "measured on a date at a SHA, not reproduced by CI". `npm test` and `npm run build` are unchanged by it.

## Running it

Prerequisites: Node 22 and `npm ci`. No network, credentials or exchange account are needed.

```bash
npm run eval:mutation -- sizing      # one module
npm run eval:mutation -- all         # every module, one after another (hours)
```

`scripts/eval/mutation.js` runs Stryker (`stryker.config.json`) on `src/engine/<module>.js` with a Jest config (`jest.mutation.config.js`) whose test set is only that module's unit suites. The suites per module are the `MODULES` table in the script: the module's own tests plus the direct consumers that reach it (candles, for one, is scored with the exits and oddsenhancers suites). A score therefore credits those consumer suites too, not the module's own tests alone. The replay, tradinglogic and `eval.golden` suites are not in any set, so the engine unit tests have to kill the mutants. It also keeps the run cheap: Stryker runs the whole selected test set once for every static mutant (one that runs when the file is loaded), and the full 3,771-test set takes about four minutes for one dry run.

The script waits while the one-minute load average is above 12 (with no time limit), runs with `concurrency: 2`, and exits 1 when a score is under the 70% break threshold. It writes `reports/mutation/<module>.json` and `reports/mutation/index.html` (the `reports/` folder is gitignored; `index.html` is the last module's). A run that crashes before Stryker writes a report prints `no report written`, leaves no `<module>.json` for that module (the script deletes the old one first) and also exits 1, so a crash and a below-70 score both exit 1: look for the fresh `<module>.json` to tell them apart. `all` exits 1 today because zones is under 70%. Do not run a bare `npx stryker run`: `stryker.config.json` lists all ten modules and the broad jest set, which is the slow configuration this script avoids. A module takes from a few minutes to about 40 minutes (exits, the longest, took 36). Run it detached, not in a foreground call that may be killed:

```bash
nohup npm run eval:mutation -- all > mutation.log 2>&1 &
```

`engine.boundedbars` is left out of the zones, trend and tradeplan sets on purpose. It builds a whole `TradingLogic` when it loads, so every mutant it reaches is static, and a zones run with it had not finished after an hour, against 2 minutes without it. Its consequence is that the `engine.trend` suite, not `engine.boundedbars`, is what covers `specRetainFromIndex` in `trend.js`.

A run that is killed leaves Stryker's sandbox copies in `.stryker-tmp/` (gitignored). `engine.risklimits` scans the repository for live-trading settings and would find them there, so delete that folder before `npm test` after an interrupted run.

`ignoreStatic` is off. No module was skipped.

`babel.config.js` and `.babelrc.js` return an empty config only when `STRYKER_PARSE_ONLY=1` is set and the caller has no name. Stryker's own Babel 8 parses sources that way. Jest's `babel-jest` names itself and `npm run build` sets neither, so both behave as before. `jest.config.js` ignores `.stryker-tmp/` so that Stryker's sandbox copy is never picked up as tests.

## Scores

Measured on 2026-12-03 and 2026-12-04, one module per run, not reproduced by CI. Source: this branch with `origin/master` merged (curve and trend were measured again after E06f-a, see below). Nine modules were measured at commit `d8a9101` (master `a0bd226` merged). Master then changed `exits.js` and its tests, so exits was measured again at commit `3d0c464` (master `afe4988` merged), with the `engine.exits.v08b` suite added to its test set. The other nine source files are identical between the two commits, and so are the suites in the test sets of eight of them. Candles' set includes `engine.exits`, whose test file gained 72 lines, so candles was measured again at `5c1ecd7` (the branch head then, with the same ten sources) and scored the same, 78 killed, 15 survived, 7 no coverage. Stryker's `RuntimeError` mutants (ones whose mutated code makes Stryker's own run error out) are not in the score. matrix has 84 of 188 and sizing 38 of 348; why so many was not investigated, and matrix's 90.4% rests on its 104 scored mutants.

| Module | Score | Killed | Survived | Timeout | No coverage | Runtime error | Mutants |
|---|---|---|---|---|---|---|---|
| candles.js | 78.0% | 78 | 15 | 0 | 7 | 0 | 100 |
| freshness.js | 80.7% | 179 | 37 | 5 | 7 | 0 | 228 |
| matrix.js | 90.4% | 94 | 10 | 0 | 0 | 84 | 188 |
| oddsenhancers.js | 87.7% | 236 | 33 | 0 | 0 | 0 | 269 |
| sizing.js | 82.6% | 256 | 43 | 0 | 11 | 38 | 348 |
| exits.js | 80.6% | 714 | 165 | 5 | 8 | 0 | 892 |
| tradeplan.js | 76.6% | 128 | 39 | 0 | 0 | 1 | 168 |
| curve.js | 94.1% | 241 | 15 | 0 | 0 | 0 | 256 |
| zones.js | 59.9% | 314 | 148 | 16 | 73 | 0 | 551 |
| trend.js | 96.7% | 319 | 11 | 0 | 0 | 0 | 330 |

Nine of ten modules are at 70% or more. Zones is below it and is the follow-up work (E06f-b).

**curve.js, E06f-a (issue #262), measured on 2026-12-04, not reproduced by CI.** The row above is the score of `src/engine/curve.js` with the new `engine.curve` suite in its test set, measured at commit `65d826c` (master `c76526b` plus this change; `curve.js` itself is unchanged). It was 62.5% before (160 killed, 39 survived, 57 no coverage). The new suite covers the placement code after `pickZonesLegacy`, the nearest-zone choice for both sides (every tier and tie-break in both storage orders) and the leg-out reading. Every one of the 15 survivors is classed as equivalent below; none is left as a gap.

**trend.js, E06f-a (issue #262), measured on 2026-12-04, not reproduced by CI.** The row above is the score of `src/engine/trend.js` with the new `engine.trend` suite in its test set (`engine.context`, `engine.modules` and `engine.trend` together), measured at commit `90196d5` (master `64a51bf` plus this change; `trend.js` itself is unchanged). It was 36.4% before (120 killed, 55 survived, 155 no coverage). The new suite covers the legacy trend (`determineTrendLegacy`), `specRetainFromIndex` and `isPivotAt`, the pivot edges (a flat top or bottom, every one of the `len` bars on each side) and the edges of the spec trend (a tolerance that cannot be read, `pivotLen` and `atrPeriod` at their limits). Every one of the 11 survivors is classed as equivalent below.

Before master was merged (head `7ae25d7`, the same runner), the scores were candles 78.0, zones 84.4, freshness 90.5, curve 62.5, trend 49.4, matrix 90.4, oddsenhancers 87.7, sizing 82.6, exits 84.1 and tradeplan 70.3 (that tradeplan test set lacked the master zonebreak and zonepair suites). Master added code to zones, freshness, exits, trend and tradeplan. The lower numbers there are most likely code that its tests do not kill, but the test sets changed too (zonebreak and zonepair were added to the zones and tradeplan sets), so the drop is not pinned on one cause.

## Equivalent mutants

An equivalent mutant changes the code without changing any behaviour a test could see, so no test can kill it. They are classed module by module in the follow-up PRs, each with the line, the mutation and the reason, never with a blanket ignore (no `// Stryker disable` comment and no `mutator.excludedMutations` entry exists). The equivalents stay in the score's denominator as survivors. The seven modules that were at 70% or more before E06f-a were not worked through for equivalents, and their surviving mutants are counted as survivors above.

### curve.js (15 survivors, all equivalent; lines as at `65d826c`)

Rows 62, 108, 157 and 256 are equivalent under two engine invariants, not for every input: a bar series has one bar per time, and two zones never start on the same bar (a zone map is keyed by its first bar's time, and supply and demand are different bases). Rows 67 and 70 hold for an `excitingBodyFraction` of 0 or more (the default is 0.5). The score alone does not show equivalence: each row is a reading of the code, checked by a reviewer against `curve.js`.

| Line | Mutation | Why no test can see it |
|---|---|---|
| 61 | `bars \|\| []` becomes `["Stryker was here"]` | With no bars the loop reads one string; its `.time` is undefined, `undefined > lastTime` is false, so it is skipped like an empty list. |
| 62 | `bar.time < first.time` becomes `<=` | Differs only for two bars with the same time. A bar series has one bar per time. |
| 67 | `first.close === first.open` becomes `false` | A bar is exciting only when its body is more than `range * fraction`, so a bar with no body (close equal to open) is never exciting for a fraction of 0 or more. The guard cannot be reached. |
| 70 | `first.close > first.open` becomes `>=` | Same reason: line 67 has already returned for `close === open`. |
| 83 | the `'demand'` label of the demand map becomes `""` | `engineType` is only compared with `'supply'` (line 90); anything else goes to the demand list. |
| 89 | the `'demand'` result becomes `""` | Same: only `'supply'` is tested, so `""` and `'demand'` both go to the demand list. |
| 103 | `bestTime = -Infinity` becomes `+Infinity` | `bestTime` is read only when `bestRank` is not null, and it is set whenever `bestRank` is set. The first zone always wins on `bestRank === null`. |
| 108 | `time > bestTime` becomes `>=` | Differs only for two zones that start on the same bar with the same distance to price. Two zones are two bases, which start on different bars. |
| 139 | `getMinBaseBody(zone) - price` becomes `+ price` | The rank is compared only between zones for one call, with the same `price`, so adding `price` instead of subtracting it keeps the order. |
| 157 | `getZoneTimeStampMilli(supply) < ...(demand)` becomes `<=` | Differs only when the supply and the demand start on the same bar; they are different bases. |
| 256 | the same comparison in `placeOnCurveLegacy` | Same reason. |
| 264, 265, 266, 267 | the labels `'supplyProx'`, `'equLow'`, `'equHigh'`, `'demandProx'` become `""` | Only the label `'currentPrice'` is looked up (line 270); the other four are never read. |

### trend.js (11 survivors, all equivalent; lines as at `90196d5`)

| Line | Mutation | Why no test can see it |
|---|---|---|
| 55 | `barRange = []` becomes `["Stryker was here"]` | For integer pivot sizes (a non-integer one fails in both versions) the extra element sits at the end of the window and is the first thing popped (line 63). Until then a window that reaches the full length contains it, `Math.max` over it is NaN, and NaN never equals a bar's high or low, so it is never a pivot. The first window checked after the pop holds only real bars. |
| 79 (four rows) | the `break` is never taken: the condition becomes `false`, `highs > count`, `lows > count`, or the block is emptied | Lines 69 and 74 already stop adding a pivot once a side holds `pivotCount`, so scanning on changes nothing. The `break` only saves time. |
| 98 (two rows) | `if (LH)` becomes `false`, or its block is emptied | The block that follows (line 102, `if (LH)`, with its own `if (HL)` giving Sideways) sets Sideways for higher lows with lower highs anyway, so the first one is redundant. |
| 167 | `tolerance < 0` becomes `<= 0` | A tolerance of exactly 0 is replaced by 0. |
| 199 | `bars.length === 0` becomes `false` | An empty array runs no loop, finds no pivot and returns 0 on line 214, as the guard does. |
| 205 | `index = -1` becomes `+1` | `index` is read only after at least 3 pivots were found, and each one sets it. |
| 207 | `i >= len` becomes `i > len` | A third pivot at index `len` gives `index - len = 0`; missing it returns 0 from line 214. Either way the answer is 0. |

## Reading a result

Open `reports/mutation/index.html`, or print the survivors of a module:

```bash
node -e "const d=require('./reports/mutation/zones.json');for(const f of Object.values(d.files))for(const m of f.mutants)if(m.status==='Survived')console.log(m.location.start.line,m.mutatorName,m.replacement)"
```

A survivor is fixed by a test that asserts a result the mutant would change. A survivor is not fixed by a test that calls the line and asserts nothing about it.
