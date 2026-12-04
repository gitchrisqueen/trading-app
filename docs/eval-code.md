# Code eval: golden fixtures

Agents will change the trading engine rule by rule to match the strategy spec ([`wiki/TradingStrategyDoc_text_only.md`](../wiki/TradingStrategyDoc_text_only.md)). The code eval is the fixed library they change it against: tiny hand-built market scenarios, one or more per spec rule, each with the spec-correct answer. A rule the engine gets wrong today is an expected failure. When a task fixes it, its fixture flips to passing. A check makes sure no rule is left without a fixture.

This is the "code eval" of section 8 of [the strategy alignment plan](plans/strategy-alignment-plan.md) (task E06a). It pins SPEC behaviour. The characterisation tests described in [testing.md](testing.md) pin CURRENT behaviour, bugs included; do not copy one into the other.

The expectations come from the spec and the diagram rulebook ([`wiki/StrategyRulesFromDiagrams.md`](../wiki/StrategyRulesFromDiagrams.md)). Where the spec's parameter table gives a default, the fixture uses it, and the registry entry says which source it comes from: an image id (`image5`), `md` (the text of the source document), or `research default` (a guess the source does not give, untested). A `research default` fixture checks the engine against a guess, not against evidence.

## Running it

Prerequisites: Node 22 (the version CI uses) and `npm ci` (or `npm install`) once, so that `node_modules/jest` exists. No network, credentials or exchange account are needed.

```bash
npm run eval:code        # prints the summary below; exit 1 on any unexpected result
npx jest eval --coverage=false   # the same tests, with Jest output per fixture
npx jest eval --coverage=false -t 'lines.demand.distal'   # one rule, by id
```

`npm run eval:costs` (E06e) is a separate eval for the simulated broker's cost fixtures. It does not belong to this procedure.

The golden suite is an ordinary Jest suite (`__tests__/eval.golden.unit.test.js`), so `npm test` and CI run it too. It reads no clock and no network: every fixture runs with Jest's fake timers fixed one hour after its last bar.

## The pieces

| Path | What it is |
|---|---|
| `eval/rules.json` | The registry. One entry per spec rule: `id`, `section` (of the text-only spec), `statement`, `source`, `implemented`, and `task` for a rule the engine does not meet yet |
| `__tests__/fixtures/golden/*.js` | The fixtures, one file per rule group. Each fixture names its rule, gives candles, the parameters in force and the expected result |
| `__tests__/fixtures/golden/drivers.js` | Feeds a fixture to the real engine (`TradingLogic`, `ChartHelper`, the fake connector) and returns what it did in spec terms. The only file that touches engine internals |
| `__tests__/eval.golden.unit.test.js` | One test per fixture, plus the registry checks |
| `scripts/eval/code-eval.js` | `npm run eval:code`: runs the suite and prints the summary |

Candles are `[open, high, low, close]` rows. The helpers in `bars.js` give them fixed timestamps (bar `i` of a timeframe lasting `tf` minutes opens at `T0 + i * tf` minutes). Every expected number in a fixture has a comment that derives it from the spec, so a reader can check it by hand. Rule groups: candles, zone shape and invalidation, zone lines, freshness, curve, trend, the decision matrix and the minimum score, the odds enhancers, entry, stop, target and exit plans, reward to risk, and position sizing.

## How a rule is judged

- `"implemented": true`: the fixtures for the rule are normal tests. They must pass.
- `"implemented": false`: they are `test.failing`. The test passes while the engine gets the rule wrong. The rule's `task` names the plan task that will fix it (strategy alignment plan, section 7).
- A fixture may set a spec parameter the engine cannot take yet (for example `score_mode: 'seiden'`). The driver reports it as unsupported and the fixture fails, so the rule is an expected failure with the task named in the registry. The values that match the engine's fixed behaviour are in `ENGINE_FIXED` in `drivers.js`; the parameters it can be given are in `SETTERS`.
- A rule can pass today by coincidence when the engine's output is constant. The strength score is always 0 and the profit-zone score is always 0 at the engine defaults, so a fixture that expects 0 passes. Those rules are marked implemented, and the task that fixes the scoring keeps them honest because it adds the fixtures that expect 1, 2 and 3.

The registry checks fail the suite when: a registry rule has no fixture; a fixture names a rule that is not in the registry; a registry entry is malformed or a rule that is not implemented has no `task`; two fixtures of one rule share a name; or any of the 18 decision-matrix cells is missing or does not match image5. The matrix table is written out a second time inside the test, so a typo in the fixtures cannot hide.

## Adding a rule and a fixture

1. Add the rule to `eval/rules.json`: a stable id such as `lines.demand.distal` (lower-case letters, digits, `_` and `.`, at least two dot-separated parts), the spec `section` (required, non-empty), a one-line `statement`, the `source`, `"implemented": false` and the `task` that will make the engine meet it, written like `T19` (`/^[TV][0-9]+[a-z]?$/`), or `"implemented": true` with no `task` if the engine already does.
2. Add a fixture to the matching file in `__tests__/fixtures/golden/` (or a new file listed in `golden/index.js`). Keep the candles few. Write the expected result in spec terms and put a comment on every number that shows how the spec gives it. Use a `kind` that already exists in `drivers.js` (`candle`, `zones`, `lines`, `legOut`, `freshness`, `enhancer`, `tradeEnhancer`, `scoreTotal`, `curve`, `trend`, `queue`, `trade`, `bracket`, `manage`, `missed`, `place`, `zonePair`, `size`, `confirmation`, `trail`), or add one.
3. If the spec is silent, do not invent an answer. Leave the rule out and raise it as an open spec question in the PR.
4. Run `npm run eval:code`. A new `implemented: false` rule must show as expected failing. A new `implemented: true` rule must show as passing.

## Flipping a rule when your task lands

When your change makes the engine meet a rule, the summary reports an unexpected pass and the test says "Failing test passed even though it was supposed to fail". For each rule listed:

1. In `eval/rules.json`, set `"implemented": true` and delete the `task` field.
2. If a fixture was unsupported, give the engine the parameter and move it in `drivers.js`: add a setter to `SETTERS` (or, if the engine now has a function the driver could not call, call it in the matching kind), and remove the value from `ENGINE_FIXED`.
3. Flip the matching `test.failing` and known-defect tests in the characterisation suite as [testing.md](testing.md) describes. The two suites are separate; both need updating.
4. List the rules you flipped in the PR description.

A rule is flipped as a whole. If a rule has several fixtures and only some start passing, the summary still reports an unexpected pass: finish the work for all of its fixtures, or split the rule into two ids (one registry entry per behaviour) so each can flip on its own.

Do not edit a fixture's expected result to make a rule pass. If you think a fixture is wrong, the spec is the arbiter: change the spec first, in its own PR, then the fixture.

## When the summary is not clean

Every non-zero line of the summary other than "expected failing" and "passing" needs action:

| Line | Meaning | What to do |
|---|---|---|
| unexpected pass | The engine now meets a rule the registry marks `implemented: false` | Flip it, as above |
| unexpected fail | A rule marked `implemented: true` fails: the engine regressed, or the fixture or spec changed | Run `npx jest eval --coverage=false -t '<rule id>'` and read the diff. Fix the engine. Do not edit the expectation. If the spec is wrong, change the spec in its own PR first |
| rules with no test run | A registry rule produced no test, so a fixture is missing, or the suite stopped before running it | Check the registry check failures below it; add the fixture |
| registry checks failed | A check in "rule registry and fixtures agree" failed. The title printed names the check | Fix the registry or the fixtures as the title says |
| suite did not load | A fixture file has a syntax error, or `eval/rules.json` is not valid JSON. The script prints the Jest error | Fix the file named in the error, then run `npx jest eval --coverage=false` for the full message |

## Current counts

Measured on 2026-12-03 from `npm run eval:code` on the #193 branch, not reproduced by CI (CI runs the same suite inside `npm test` and does not print this table). Issue #193 added 3 rules and 5 fixtures for one zone pair over several bars (the `zonePair` kind runs decisions, added bars, placement passes and a finished trade in order); before it the counts were 161 rules, 166 fixtures, 161 passing. Issue #179 added 3 rules and 6 fixtures for a queued limit entry once price reaches the zone (the `place` kind runs one placement pass); before it the counts were 158 rules, 160 fixtures, 158 passing. Earlier: measured on the T21 branch (issue #66) merged with T23, not reproduced by CI (CI runs the same suite inside `npm test` and does not print this table). Before T21 the counts were 156 rules, 158 fixtures, 142 passing and 14 expected failing, all 14 owned by T21; T21 implemented all 14 and added 2 rules with one fixture each (`enhancer.profit.no_fresh_opposing` and its supply twin). Before T23 the counts were 125 passing and 31 expected failing; before T20, 156 rules, 158 fixtures, 119 passing and 37 expected failing.

| | Count |
|---|---|
| Rules in the registry | 164 |
| Fixtures | 171 |
| Passing (implemented) | 164 |
| Expected failing | 0 |
| Unexpected pass or fail | 0 |
| Decision-matrix cells covered | 18 of 18, all pass (T22 fixed the two that read the ITF zone: High / Supply / Uptrend and Low / Demand / Downtrend) |

No rule is an expected failure now: T18 (9 rules), T19, T20 (6 rules, demand and supply), T21 (14 rules: the entry zone, ATR strength, the profit zone per trade and the minimum score with its two modes) and T23 (17 rules: exit plans, trail, entry modes, missed entries and the stop buffer, including the two stop-buffer rules `trade.stop.buffer_beyond_distal.*` that T19 moved to it) are all implemented. The exit, trail, entry-mode and buffer parameters are `SETTERS` in `drivers.js` (the spec's `exit_plan: 'opposing_zone'` is the engine's `exitPlan: 'zone_target'`), and the `confirmation` and `trail` kinds drive the engine; a `trail` fixture gives the LTF row its entry filled at (`filledBar`), because the trail counts only violations after the fill. The `queue` kind reads the entry mode from the queued order's type (a market order is a confirmation entry), and `score.seiden.confirmation_at_8` adds a confirming candle to its scenario, because a confirmation entry needs one (spec section 10, item 22). Four T22 curve fixtures changed their input bars with T19 (`curve.js`), and the two "price outside the range" fixtures changed again with T20: a bar that reaches into a zone is now a visit, which makes the zone not fresh, so they gap over the zone and run on `zone_detection: 'legacy'`: under the spec zone detection a close beyond a zone's distal line removes the zone (spec 5.1) and a single boring candle is a base, so the two "price outside the range" fixtures close inside the zone at most half deep, the "no fresh demand" retest bar is exciting, and the two "nearest fresh" fixtures run on `zone_detection: 'legacy'`, because a newer demand below an older one can only form after a close that removes the older one. No expected result changed.

## Lookahead test (E06b)

The golden fixtures pin what the engine decides. The lookahead test pins something else: that no run ever uses data
from after the moment it is acting. The aggregator throws when asked for a future bar, which guards one door. This
test guards the whole harness from outside. It does not care how a leak would happen, only that it shows.

```bash
npm run eval:lookahead                  # the whole test, about 20 to 30 seconds without coverage (measured on 2026-12-03, shared host)
npx jest eval.lookahead --coverage=false -t 'lookahead: carry'   # one strategy
npx jest eval.lookahead --coverage=false -t 'the test can fail'  # only the negative controls
```

It is `__tests__/eval.lookahead.unit.test.js` with its helpers in `__tests__/fixtures/lookahead.js`, an ordinary Jest
suite, so `npm test` and CI run it. It is not part of `npm run eval:code` (that script runs the golden suite only, and
this one is slower), in the way `npm run eval:costs` is separate.

**What it does.** For each strategy the run command supports it writes synthetic 1-minute bars (and, where the run reads
funding, hourly funding rows) to a temporary folder and runs the real run command path, `runFromConfig` in
`scripts/backtest/run.js`: the historical connector, the aggregator, the simulated broker and the strategy, then the
report's trade log and daily equity points. It runs once on the original data, and once for each of four changes to
everything from a cut time T on:

| Change | What happens to the data from T on |
|---|---|
| `shift` | every price x 1.4 (a large gap at T), volume + 1 |
| `reflect` | every price mirrored around the last close before T, so every move reverses |
| `nudge` | one tick up or down by minute parity, volume + 1: the smallest change that is a change |
| `truncate` | the data, and the replay, end at T (the strongest form) |

The scenarios are `zones` (the real engine, hourly preset, seeded bars), `zones` with `fundingHistory`, `tsmom` and
`carry` (daily bars and, for carry, funding as the signal). A test fails when a strategy is added to `STRATEGIES` in
`scripts/backtest/run.js` without a scenario. For the two funding scenarios, funding rows alone are changed in a
separate run (every cut for carry, two for the slower zones replay), so a leak through the funding file shows without
a price change to hide behind. Cut times
sit inside a 5-minute, 15-minute and hourly bar, on a boundary, one minute before and after one, inside the venue's
daily bar (08:00 UTC), at the day a position flips, and near the start and the end of the replay.

**The "before T" rule.**

- A bar is in the future when its open time is T or later. The 1-minute bar that opens one minute before T closes at T
  and is the past.
- A higher-timeframe bar that is still open at T closes after T, so anything decided on its close is dated after T. A
  mid-day T falls inside a daily bar, a mid-hour T inside an hourly bar.
- A funding row is in the future when its hour begins at T or later. A row's `time_ms` is the end of its hour, so the
  row that ends at T is known at T and a decision dated T may read it.
- The reference is the truncated run, which never sees anything from T on. Every other run must start with exactly its
  ledger rows, order requests and decisions, in order; its trades that closed before T and its daily equity points dated up to
  T must be identical, every figure included (MAE, MFE, fees, funding). Comparing against the truncated run is exact where comparing
  dates is not: an order request dated T can answer a fill on bar T or the bar that closed at T, and only the
  run that never saw bar T tells which. A record dated before T that the truncated run did not make is also a failure.
- At the end of its data a run does not close what it holds: a position open at T stays open, and the report marks it at
  the last close with a pretend exit fee. Trades still open at the end are therefore left out of the comparison, and
  the activity checks below make sure a position is held across the cut in most cases.

A failure names the first differing record and its time, with both versions, and says how many kinds of record
differ. Each case first asserts activity before T (orders placed, fills, decisions, and whether a position is held at
T), so a quiet fixture fails loudly, and that the `shift` and `reflect` changes, of bars and of funding alone, reach
the strategy (the future of a changed run differs from the original's), so those two cannot pass by being ignored.

**The test can fail.** A property test without a negative control is not evidence. The last block builds three
deliberately leaky stand-ins, in the test file only (nothing in `src/`, and the run command has no way to select
one), runs each through the same comparison and asserts it is caught, at the expected record:

- a `tsmom` strategy that reads the close of a later daily bar straight from the connector's store, around the
  aggregator's guard (the strategy side);
- a `carry` strategy that takes a funding row's `time_ms`, the end of its hour, for its start, and so reads the hour
  still running at the decision (the funding signal side);
- a connector that hands the broker each bar widened by the next bar's range, so resting orders fill one bar early (the
  broker side).

The comparison's own cases check it names a difference in every kind of record before T (ledger, requests, decisions,
trade log, equity points) and ignores everything dated after T.

**Known approximation, pinned.** The broker charges the hour in progress at its own funding rate, which the row for that hour (dated
at its end) has not yet published. A run cut mid-hour therefore charges that hour at the previous rate, and the full
run at its own: the funding amounts and the running balance in the ledger differ for the hour in progress. This is accounting for a cost, not a
decision, and the hours before it are identical. A test pins exactly that difference and that order calls, decisions and fills are unaffected
in that case. The funding perturbation changes hours that begin at or after T, so it does not exercise this hour.

**When it fails.** Read the first line of the message: it gives the earliest differing record, its time, both versions
and the kind of change that produced it. Re-run that one cut (`-t 'cut: <name>'`). If the `truncate` run is the only one
that differs, the harness used something it should not have had at T. If only `shift` or `reflect` differ, a decision
depends on the size of a later price. The test relies on `connector.store`, `processBar`, the venue's
`barOffsetsMinutes` and the ledger field names `type`, `time` and `position`; a rename in `src/` shows as a TypeError,
not as a lookahead message. The suite took 26.7 s and 38.6 s in two CI runs on 2026-12-03 (in band, with coverage); each test has a 120 s
timeout, which is the failure to expect on a very slow runner.

**What it does not cover.**

- Reach beyond the tail: every run except `truncate` ends at the cut plus a tail (6 hours for the `zones` scenarios, 3
  days for `tsmom` and `carry`) and its data file stops there. A leak that reads further ahead than the tail finds no
  data in the changed run and none in the truncated run, so it is not caught.
- A leak through data preparation outside the run loop: how the data files are written and loaded, resampling done
  before the run, indicator caches built on the full series. The test writes the data it changes itself.
- Parameters tuned on the full period: a threshold chosen with the whole sample in view leaks in a way no change of
  later bars shows. The walk-forward runner and the holdout address that, not this test.
- The holdout: no real market data is read, only synthetic bars.
- Mark price versus trade price (live stops trigger on mark price, the backtest on trade price), and anything the
  synthetic data cannot show: a real feed's revisions, late or corrected bars.
- The funding rate of the hour in progress as an input to sizing: the cuts for the funding scenarios sit on hour
  boundaries, so the one place a mid-hour decision could size from a not-yet-known funding charge is only pinned
  (above), not perturbed.
- Leaks that act only on data shapes the fixtures lack: bars with gaps, a manifest with recorded gaps, a different
  venue or an instrument with a spec of its own.
- Anything the runner test below does not reach: it uses `tsmom` on sparse daily bars only, so no zones leg or window
  is run, and its pooled figures and overlap rows use an R multiple the test builds from each trade's net PnL over a
  fixed risk unit, not the engine's own R. A leak that only the zones engine would show inside a leg or window is
  covered by the single-run test above, not by this one. A `tsmom` base takes one candidate, so the walk-forward
  runs with several candidates either use a small stand-in window runner or give three identical engine replays that
  a test hook tells apart (see the controls of issue #296 below). What those controls leave out is listed there.
- Strategy logic that is correct today and not exercised: the `zones` scenario runs the default parameters, and a leak
  that only a legacy rule set or a non-default exit plan would show needs its own scenario.

### The portfolio and walk-forward runners (issue #182)

`__tests__/eval.lookahead.runners.unit.test.js` (also run by `npm run eval:lookahead`) applies the same idea to the two
runners that call `runFromConfig` once per leg or window. It uses `tsmom` on sparse daily synthetic bars, so each test
runs in seconds. It changes no code in `src/` or `scripts/`.

- **Portfolio** (`runPortfolio`, two legs on different paths). One leg's bars are changed (`shift`, `reflect`, `nudge`)
  from a cut time T on. The other leg's trades, ledger hash and summary row must be identical to the original run. The
  changed leg's trades that closed before T must be identical. Trial ids carry the wall clock, so the test pins the
  trial start time to make summary rows comparable.
- **Portfolio, pooled summary** (issue #296). `tsmom` trades carry no R multiple, so a second test gives each closed
  trade its own net PnL over a fixed risk unit (a function of that trade alone) and runs the real `runPortfolio`. Its
  pooled step, `summarise`, is wrapped so that it receives only the trades that closed before T. The pooled figures and
  the weekly overlap rows (which now have R multiples to pool) must be identical when leg 2's bars change from T on
  (`shift`, `reflect`, `nudge`). Because the wrapper feeds `summarise` only pre-T trades, this checks what the runner's
  pooled step does with them (leg order, pooling, window, overlap), not that the legs' trades are causal: the leg
  checks above do that.
- **Walk-forward** (`runWalkForward`). Changing the bars after a fold's training window ends must change none of that
  fold's candidate scores or its selected candidate. Changing them after its test window ends must also change none of
  its test trades, while the next fold's trades do change. The stitched out-of-sample trades of the first fold must
  equal those of a walk-forward whose data and `to` end at that fold's test boundary. This runs on the real window
  runner (one candidate, so its selected candidate cannot vary) and on a stand-in window runner with three candidates,
  so that selection compares different scores. Only two folds are built and every perturbation starts at fold 1's
  boundaries.
- **Negative controls, and what they prove.** The portfolio check must fail when leg 1's data is replaced by a copy of
  leg 2's bars moved one day earlier, and must pass on the clean run. That shows the comparison detects a dependence of
  one leg on another leg's later data; `runPortfolio` has no cross-leg channel of its own, so a leak in `summarise` or
  `planLegs` is not controlled. The walk-forward check must fail for a stand-in window runner that scores candidates
  in training with bars from the next window, and must pass for the honest stand-in. That shows the comparison detects
  a window runner that reads past its window.
- **Negative controls added by issue #296.** (1) Pooled step: the same wrapper rescales every trade's R by the mean
  absolute R of all trades of both legs, future trades included. The pooled figures from pre-T trades then change when
  leg 2's bars change from T on, so the check fails, while the same wrapper without the rescale passes. This shows
  only that the comparison would catch a pooled step that normalises with future trades. The wrapper hands the real
  `summarise` pre-T trades only, so it never sees a future trade: a real leak inside `summarise` over its input trades
  is masked by this setup and is not controlled, and the first pooled test passes close to by construction. (2) Walk-forward selection through the real
  path: `runWalkForward`, `scoreTrades`, `selectCandidate` and `checkWindowTrades` run unchanged over the real window
  runner and engine, and a hook after the window runner adds to each training trade's R the next month's price move,
  signed by a lookback-day momentum signal and weighted by the lookback. After a `reflect` change of bars from the end of
  the training window, the leaky run's candidate scores or selected candidate differ and the check fails, while the same
  path without the hook passes. A `tsmom` base takes no tunable override (they are zones keys), so the three
  candidates run the same engine replay and differ only through that hook: the engine side of candidate parameters is
  not exercised. (3) A training window widened into its test window is rejected by `runWalkForward` with
  `OUTSIDE_WINDOW`; that is the runner's own guard, not the lookahead comparison. Still without a negative control: a
  leak inside `summarise` (above), `selectCandidate` or `scoreTrades` themselves (the hook sits in the window runner's result, not in them),
  a leak in the real window runner or `windowConfig` that keeps trades inside the window, a stitching error, and
  `planLegs`.
- **Running it.** `npx jest eval.lookahead.runners --coverage=false` (about 5 s for the 14 tests, measured locally on 2026-12-04 on a busy host, not
  reproduced by CI; the file sets a 120 s Jest timeout, like the single-run test), or `-t 'portfolio lookahead'`,
  `-t 'pooled summary'` and `-t 'walk-forward lookahead'`. A failure prints a short message such as
  `leg 1 ledger hash differs`, `fold 1 candidate scores differ` or `pooled figures differ`, with the kind of change in
  the test title. A control that fails to catch its leak fails the same way: its assertion expects one of those
  messages and receives null.

## Determinism test (E06c)

```bash
npm run eval:determinism
npm run eval:determinism -- -t 'walk-forward'   # walk-forward, doubled costs and stitched score
npm run eval:determinism -- -t 'comparison catches'   # clock and randomness negative controls
```

The suite took 5.977 s in CI (run 47230032702, 2026-12-03, with coverage) and 3.3 s in a local run without
coverage (Jest time, 2026-12-03, not reproduced by CI). It needs Node 22 and `npm ci`, like the rest of the suite. It runs
`__tests__/eval.determinism.unit.test.js`, an ordinary Jest suite included in `npm test` and CI. Run it separately
from the golden-fixture command, `npm run eval:code`.

**What it does.** It replays fixed synthetic data with the real run command for `zones`, `tsmom`, and `carry`.
Each case must place orders, fill them and record decisions. A roster check requires a case for every name in
`STRATEGIES`. It compares the full manifest, including the config, ledger, request and decision hashes, and the
replay files, trade log, report, metrics and trial records. The two-fold zones walk-forward compares both
training and test runs, `folds.json`, the stitched trades, equity and metrics, `costs2x.json` and its replays,
and the stitched scorer's `score.json` and `stitched-baselines.json`. Both cost levels must produce a finite
score. The small sample fails the trade-count floor.

The baseline test exercises `runRandomEntry` through the baseline writer for broker fills and the maker-entry
cost bound. It compares whole files at master seed 17, then uses seed 23 and requires both expectancy
distributions to change. It checks that the remaining baseline fields, the rest of the report and all replay
files stay equal. Each same-seed pair changes the host `Date` and the ambient `Math.random()` stream while
keeping the simulated clock and configured inputs fixed. Two test-only strategy stubs record either
`Date.now()` or `Math.random()` during a replay. The same file comparison must catch each in `decisions.json`.

**What is held fixed.** Each pair shares the input files and explicit run, walk-forward, costs and score IDs.
The trial writer, synthetic Git provenance and injected trial time are fixed so trial IDs and references can
be compared as written. Each pass has its own temporary output root and trial ledger. The test captures the
actual fold and risk-limit lines for the scorer's log input, omitting command banners with output paths.
The workspace is removed after each test.

**What is normalised.** The comparison replaces only the run manifest's `created_at`, `timing.load_seconds`,
`timing.replay_seconds` and `timing.bars_per_second`, and the trial ledger's `wall_seconds` and `prev` links.
The ledger chain is validated first because its links hash records that include wall time. The test retains
the byte order of the rest of every file, including keys, rows, whitespace, market timestamps, numeric
precision and hashes. Outputs are compared by relative filename so separate output roots can be used.

**Reading a failure.** A byte mismatch names the file and first differing offset and shows nearby text from
each run. Start with `decisions.json`, `requests.json` or `ledger.json` to trace differences in signals, orders
or fills. For differences in folds, metrics or scores, follow the fold, trial and hash references back to
the producing run. A roster or activity failure means a case is missing or no longer exercises its intended
path. If a negative control fails, check that its injected decision reaches the file comparator.

**Limits.** The pairs run in one Jest process on one host. The suite does not establish reproducibility
across Node versions, operating systems, machines or input datasets. It exercises the scorer on a small
research fixture and does not run leaderboard generation, the locked holdout or the live exchange.

The ambient perturbation is narrow: the faked clock differs between passes only by the day of the month, and it
is frozen inside a run, so elapsed-time deltas, month or year logic, `crypto.randomUUID`, `randomBytes` and a
`Math.random` reference captured at import time are not perturbed. Object key order, directory listing order and
input file order are the same in both passes, and only two passes are compared, so a rare ordering effect can
pass. The negative controls cover the `tsmom` replay and its `decisions.json` byte comparison only. The go/no-go
path, which defaults to the current time, is not run. A hard kill of Jest (out of memory, SIGKILL) leaves its
temporary folders in the system temp directory; they are safe to delete.

## Not covered

These spec rules have no fixture yet, with the reason:

- Zone entry (spec section 10, item 23): the spec marks it not implemented, because the source gives no trigger price.
- Key Conditions, Asset-Class Specific and All Asset Classes enhancers (item 27): not defined in the source.
- ATR smoothing: the spec says ATR(14) and the source does not say simple or Wilder. The spec chooses simple (section 12 item 33, a research default, added with T22) and `atr.js` tests `candles.getAtr`, but the enhancer and trade fixtures still keep every ATR comparison clear of its threshold under either method (see the comments in `enhancers.js`), so the stop-buffer ATR term and the exact 1.5 x ATR and 1.0 x ATR boundaries are not tested here. The exact strength boundaries are tested by `engine.oddsenhancers.unit.test.js`, whose fixture has an ATR of exactly 10 under either method.
- Strength: a leg-out that reverses (an exciting drop after the rally) is cut at the reversal (spec section 12 item 41): a research default with a unit test and no golden fixture.
- Timeframe presets (item 24, task T25), the "last closed LTF bar close is current price" rule (item 6), and the order a stop is placed after a fill (item 30, covered by the bracket tests): not part of the zone, curve, trend and trade logic these fixtures drive.
- "Without cutting through candles" (image25, image8), the look-back that finds the zone: the spec gives no stop rule for the search. The nearest-fresh curve fixtures touch it; no rule tests it alone.
- The leg-in as "a series of exciting candles" (image26): the spec sets the minimum at one candle (`min_legin_candles = 1`), which `zone.legin.required` covers. A fixture for a longer leg-in would only test a parameter that has no source.
- Whether the matrix reads the LTF zone in every cell (item 13) is covered by the High / Supply / Uptrend and Low / Demand / Downtrend cells, which give the LTF bars only.
