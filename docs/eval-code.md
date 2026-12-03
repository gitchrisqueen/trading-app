# Code eval: golden fixtures

Agents will change the trading engine rule by rule to match the strategy spec ([`wiki/TradingStrategyDoc_text_only.md`](../wiki/TradingStrategyDoc_text_only.md)). The code eval is the fixed library they change it against: tiny hand-built market scenarios, one or more per spec rule, each with the spec-correct answer. A rule the engine gets wrong today is an expected failure. When a task fixes it, its fixture flips to passing. A check makes sure no rule is left without a fixture.

This is the "code eval" of section 8 of [the strategy alignment plan](plans/strategy-alignment-plan.md) (task E06a). It pins SPEC behaviour. The characterisation tests described in [testing.md](testing.md) pin CURRENT behaviour, bugs included; do not copy one into the other.

The expectations come from the spec and the diagram rulebook ([`wiki/StrategyRulesFromDiagrams.md`](../wiki/StrategyRulesFromDiagrams.md)). Where the spec's parameter table gives a default, the fixture uses it, and the registry entry says which source it comes from: an image id (`image5`), `md` (the text of the source document), or `research default` (a guess the source does not give, untested). A `research default` fixture checks the engine against a guess, not against evidence.

## Running it

```bash
npm run eval:code        # prints the summary below; exit 1 on any unexpected pass or fail
npx jest eval --coverage=false   # the same tests, with Jest output per fixture
```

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
- A fixture may set a spec parameter the engine cannot take yet (for example `exit_plan: 'plan1'` or `stop_buffer_ticks: 2`). The driver reports it as unsupported and the fixture fails, so the rule is an expected failure with the task named in the registry. The values that match the engine's fixed behaviour are in `ENGINE_FIXED` in `drivers.js`; the parameters it can be given are in `SETTERS`.
- A rule can pass today by coincidence when the engine's output is constant. The strength score is always 0 and the profit-zone score is always 0 at the engine defaults, so a fixture that expects 0 passes. Those rules are marked implemented, and the task that fixes the scoring keeps them honest because it adds the fixtures that expect 1, 2 and 3.

The registry checks fail the suite when: a registry rule has no fixture; a fixture names a rule that is not in the registry; a registry entry is malformed or a rule that is not implemented has no `task`; two fixtures share a name; or any of the 18 decision-matrix cells is missing or does not match image5. The matrix table is written out a second time inside the test, so a typo in the fixtures cannot hide.

## Adding a rule and a fixture

1. Add the rule to `eval/rules.json`: a stable id such as `lines.demand.distal`, the spec section, a one-line statement, the source, `"implemented": false` and the `task` that will make the engine meet it (or `"implemented": true` if it already does).
2. Add a fixture to the matching file in `__tests__/fixtures/golden/` (or a new file listed in `golden/index.js`). Keep the candles few. Write the expected result in spec terms and put a comment on every number that shows how the spec gives it. Use a `kind` that already exists in `drivers.js` (`candle`, `zones`, `lines`, `legOut`, `freshness`, `enhancer`, `tradeEnhancer`, `scoreTotal`, `curve`, `trend`, `queue`, `trade`, `bracket`, `manage`, `missed`, `size`, `confirmation`, `trail`), or add one.
3. If the spec is silent, do not invent an answer. Leave the rule out and raise it as an open spec question in the PR.
4. Run `npm run eval:code`. A new `implemented: false` rule must show as expected failing. A new `implemented: true` rule must show as passing.

## Flipping a rule when your task lands

When your change makes the engine meet a rule, the summary reports an unexpected pass and the test says "Failing test passed even though it was supposed to fail". For each rule listed:

1. In `eval/rules.json`, set `"implemented": true` and delete the `task` field.
2. If a fixture was unsupported, give the engine the parameter and move it in `drivers.js`: add a setter to `SETTERS` (or, if the engine now has a function the driver could not call, call it in the matching kind), and remove the value from `ENGINE_FIXED`.
3. Flip the matching `test.failing` and known-defect tests in the characterisation suite as [testing.md](testing.md) describes. The two suites are separate; both need updating.
4. List the rules you flipped in the PR description.

Do not edit a fixture's expected result to make a rule pass. If you think a fixture is wrong, the spec is the arbiter: change the spec first, in its own PR, then the fixture.

## Current counts

Measured on 2026-12-03 from `npm run eval:code` at the commit that added the eval, not reproduced by CI (CI runs the same suite inside `npm test` and does not print this table).

| | Count |
|---|---|
| Rules in the registry | 133 |
| Fixtures | 134 |
| Passing (implemented) | 61 |
| Expected failing | 72 |
| Unexpected pass or fail | 0 |
| Decision-matrix cells covered | 18 of 18 (16 of 18 pass today; the two that fail, High / Supply / Uptrend and Low / Demand / Downtrend, use the ITF zone in the engine instead of the LTF zone) |

Expected failures by the plan task that fixes them: T18 sizing and reward-to-risk (9), T19 zone shape, lines and stop (22), T20 freshness (3), T21 odds enhancers and minimum score (9), T22 curve, trend and matrix (15), T23 exit plans, trail, entry modes and missed entries (14). T19 also covers the stop and reward-to-risk fixtures that depend on the wick distal line.

## Not covered

These spec rules have no fixture yet, with the reason:

- Zone entry (spec section 10, item 23): the spec marks it not implemented, because the source gives no trigger price.
- Key Conditions, Asset-Class Specific and All Asset Classes enhancers (item 27): not defined in the source.
- ATR smoothing: the spec says ATR(14) and does not say simple or Wilder. The fixtures keep every ATR comparison clear of its threshold under either method (see the comments in `enhancers.js`), so the stop-buffer ATR term and the exact 1.5 x ATR and 1.0 x ATR boundaries are not tested.
- Timeframe presets (item 24, task T25), the "last closed LTF bar close is current price" rule (item 6), and the order a stop is placed after a fill (item 30, covered by the bracket tests): not part of the zone, curve, trend and trade logic these fixtures drive.
- Whether the matrix reads the LTF zone in every cell (item 13) is covered by the High / Supply / Uptrend and Low / Demand / Downtrend cells, which give the LTF bars only.
