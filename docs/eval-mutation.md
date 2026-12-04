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

The script waits while the one-minute load average is above 12 (with no time limit), runs with `concurrency: 2`, and exits 1 when a score is under the 70% break threshold. It writes `reports/mutation/<module>.json` and `reports/mutation/index.html` (the `reports/` folder is gitignored; `index.html` is the last module's). A run that crashes before Stryker writes a report prints `no report written`, leaves no `<module>.json` for that module (the script deletes the old one first) and also exits 1, so a crash and a below-70 score both exit 1: look for the fresh `<module>.json` to tell them apart. `all` exits 1 today because trend is under 70%. Do not run a bare `npx stryker run`: `stryker.config.json` lists all ten modules and the broad jest set, which is the slow configuration this script avoids. A module takes from a few minutes to about 40 minutes (exits, the longest, took 36). Run it detached, not in a foreground call that may be killed:

```bash
nohup npm run eval:mutation -- all > mutation.log 2>&1 &
```

`engine.boundedbars` is left out of the zones, trend and tradeplan sets on purpose. It builds a whole `TradingLogic` when it loads, so every mutant it reaches is static, and a zones run with it had not finished after an hour, against 2 minutes without it. Its consequence is that `specRetainFromIndex` in `trend.js` has no test in the trend set (see the trend row below).

A run that is killed leaves Stryker's sandbox copies in `.stryker-tmp/` (gitignored). `engine.risklimits` scans the repository for live-trading settings and would find them there, so delete that folder before `npm test` after an interrupted run.

`ignoreStatic` is off. No module was skipped.

`babel.config.js` and `.babelrc.js` return an empty config only when `STRYKER_PARSE_ONLY=1` is set and the caller has no name. Stryker's own Babel 8 parses sources that way. Jest's `babel-jest` names itself and `npm run build` sets neither, so both behave as before. `jest.config.js` ignores `.stryker-tmp/` so that Stryker's sandbox copy is never picked up as tests.

## Scores

Measured on 2026-12-03 and 2026-12-04, one module per run, not reproduced by CI. Source: this branch with `origin/master` merged (curve was measured again after E06f-a, see below). Nine modules were measured at commit `d8a9101` (master `a0bd226` merged). Master then changed `exits.js` and its tests, so exits was measured again at commit `3d0c464` (master `afe4988` merged), with the `engine.exits.v08b` suite added to its test set. The other nine source files are identical between the two commits, and so are the suites in the test sets of eight of them. Candles' set includes `engine.exits`, whose test file gained 72 lines, so candles was measured again at `5c1ecd7` (the branch head then, with the same ten sources) and scored the same, 78 killed, 15 survived, 7 no coverage. Stryker's `RuntimeError` mutants (ones whose mutated code makes Stryker's own run error out) are not in the score. matrix has 84 of 188 and sizing 38 of 348; why so many was not investigated, and matrix's 90.4% rests on its 104 scored mutants.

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
| zones.js | 94.6% | 504 | 30 | 17 | 0 | 0 | 551 |
| trend.js | 36.4% | 120 | 55 | 0 | 155 | 0 | 330 |

Nine of ten modules are at 70% or more. The one below it is the follow-up work (E06f-a, second half, for trend). The zones row is the E06f-b measurement, described under "Zones (E06f-b)" below. Most of the trend gap is no coverage: the legacy trend path and `specRetainFromIndex` have no test in the trend set.

**curve.js, E06f-a (issue #262), measured on 2026-12-04, not reproduced by CI.** The row above is the score of `src/engine/curve.js` with the new `engine.curve` suite in its test set, measured at commit `65d826c` (master `c76526b` plus this change; `curve.js` itself is unchanged). It was 62.5% before (160 killed, 39 survived, 57 no coverage). The new suite covers the placement code after `pickZonesLegacy`, the nearest-zone choice for both sides (every tier and tie-break in both storage orders) and the leg-out reading. Every one of the 15 survivors is classed as equivalent below; none is left as a gap.

Before master was merged (head `7ae25d7`, the same runner), the scores were candles 78.0, zones 84.4, freshness 90.5, curve 62.5, trend 49.4, matrix 90.4, oddsenhancers 87.7, sizing 82.6, exits 84.1 and tradeplan 70.3 (that tradeplan test set lacked the master zonebreak and zonepair suites). Master added code to zones, freshness, exits, trend and tradeplan. The lower numbers there are most likely code that its tests do not kill, but the test sets changed too (zonebreak and zonepair were added to the zones and tradeplan sets), so the drop is not pinned on one cause.

## Zones (E06f-b)

Before: zones.js 59.9% (314 killed, 16 timeout, 148 survived, 73 no coverage), measured on 2026-12-04 at master `c76526b`, the same figures as the first measurement above. After: **94.6%** (504 killed, 17 timeout, 30 survived, 0 no coverage, 0 runtime error, 551 mutants), measured on 2026-12-04 on commit `6f64c38` (master `c76526b` plus the tests of this change; `npm run eval:mutation -- zones` exited 0), not reproduced by CI. The tests are in `__tests__/engine.zones.edges.unit.test.js`, now in the zones test set of `scripts/eval/mutation.js`. A new suite was needed because `engine.boundedbars`, the existing check of the bounded zone update, is kept out of the zones set (it builds a whole `TradingLogic`, so it is too slow under Stryker). The new suite repeats its idea on a lighter series: the bounded update is compared with a scan of every bar, bar by bar, on seeded random candles with the newest bar revised. All 73 no-coverage mutants were in the zone registry and the bounded update, which no suite in the set reached before. No production code changed.

## Equivalent mutants

An equivalent mutant changes the code without changing any behaviour a test could see, so no test can kill it. They are classed module by module in the follow-up PRs, each with the line, the mutation and the reason, never with a blanket ignore (no `// Stryker disable` comment and no `mutator.excludedMutations` entry exists). The equivalents stay in the score's denominator as survivors. The seven modules that were at 70% or more before E06f-a were not worked through for equivalents, and their surviving mutants are counted as survivors above.

### zones.js (30 survivors, all equivalent; lines as at `6f64c38`)

The 30 survivors of zones.js are all classed below, each with the line, the mutation and the reason, and counted as survivors in the 94.6%. The reasons are readings of the code, except the `typeof key` ones (line 590), which were checked by running the original and each mutant on every map of up to four keys from NaN, 3, 10, Infinity, -Infinity, '10', 'x', 0 and -0. The 529 row is the least checked: it is an argument from where the held bars start.


| Line | Mutation | Why no test can tell |
|---|---|---|
| 169 | `k >= 0` to `true` | `exciting[-1]` is undefined, so the leg-in loop stops at the start of the series anyway. |
| 173 | `k < list.length` to `true` or `k <= list.length` | `exciting[list.length]` is undefined, so the leg-out loop stops at the end of the series anyway. |
| 186 | `legOutDirection > 0` to `>= 0` | The first leg-out candle is exciting, so its body is more than 0 and its direction is never 0. This holds for an `excitingBodyFraction` of 0 or more (the default is 0.5). |
| 199 | `legInDirection > 0` and `legOutDirection > 0` to `>= 0` | Same, with the same precondition: an exciting candle has a body, so a direction is never 0. |
| 231 | `i < list.length` to `i <= list.length` | The extra pass starts a base at the end of the list, which has no leg-out, so `specZoneAt` returns null. |
| 237 | `j + 1 < list.length` to `j + 1 <= list.length`, and `j + 1` to `j - 1` in that test | Both let the base run one bar past the end of the list. A base that reaches the end has no leg-out, so the result is null either way. |
| 271 | `height > 0` to `true` or `>= 0` | With height 0 the proximal and distal lines are equal. A close into the zone (depth above 0) is a close beyond the distal line and returns first. Otherwise `depth / 0` is `-Infinity` or `NaN`, and neither is above `invalidateDepth`. |
| 346, 505 | `scanStart !== undefined` to `true` | With no scan start, `key < undefined` is false, so no previous zone is kept, the same as the guard. |
| 397 | `i < this.keys.length` to `true` or `<=` | `this.keys[this.keys.length]` is undefined, and `undefined < to` is false, so the loop ends there anyway. |
| 511 | `start < cut` to `true` or `start <= cut` | When `start` is at or past `cut`, `keysBetween(start, cut)` has no key in range, so nothing is read from the registry. |
| 529 | the whole test to `true`, `&&` to `\|\|`, `invalidation === null` to `true` | The branch settles a removed key from the held bars again. Its key is at or after the start of the held bars, so the same bars give the same first invalidating bar that is already recorded, or that `recheckPending` just settled. |
| 538 | `!registry.get(key)` to `true` | It only replaces the zone the registry holds with an equal one: the two differ at most in `legOutEndTime`, which `zoneInvalidation` never reads. This is a reading of the code; the differential test (3 seeds) does not kill it. |
| 590 | the guard to `true`, `typeof key !== 'number'` to `false` or `=== 'number'`, `'number'` to `""` | The fallback gives the same answer as the one-pass loop for every finite key. `Number.isFinite` is false for any non-number, so the `typeof` part of the guard changes nothing. |
| 593 | `key > newest` to `>=` | Map keys are distinct, so `key` never equals `newest`. |
| 654, 681 | `compareKeys(...) > 0` to `>= 0` | A tie needs two keys with the same string; the keys are numbers (bar times), so none do. |
| 677 | `first === undefined` to `false` | `compareKeys(key, undefined)` compares `"<key>,"` with `"undefined,"`; a number's string starts with a digit, `-`, `I` or `N`, all before `u`, so the first key is taken anyway. |
| 677 | `compareKeys(key, firstKey) < 0` to `<= 0` | Same: no ties between number keys. |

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

## Reading a result

Open `reports/mutation/index.html`, or print the survivors of a module:

```bash
node -e "const d=require('./reports/mutation/zones.json');for(const f of Object.values(d.files))for(const m of f.mutants)if(m.status==='Survived')console.log(m.location.start.line,m.mutatorName,m.replacement)"
```

A survivor is fixed by a test that asserts a result the mutant would change. A survivor is not fixed by a test that calls the line and asserts nothing about it.
