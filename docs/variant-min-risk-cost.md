# Variant V13: cost-aware minimum risk

Issue #180. Skip a zone trade whose planned risk is smaller than N times its round-trip cost. Off by default. This is
a research filter, not a rule of the course: it is a candidate for the program's second goal (the documented rules
plus one stated filter, `docs/go-no-go/preregistration.md` section 2, G2 row 9), and it is never part of the verdict
on the strategy as written.

## Why

The first breadth run ([backtest-portfolio.md](backtest-portfolio.md), "Breadth runs") found the daily legs about
break-even before costs (gross mean R 0.009 on BTC-PERPETUAL, 0.138 on ETH-PERPETUAL) with fees taking 0.14R to
0.18R a trade. The engine sizes every trade to the same risk, so a trade with a tight stop carries a large notional,
and its fees are a large share of R. The spec gives no minimum zone height or stop distance. The engine carried an old
TODO for this check in `src/engine/trademanager.js`.

## The rule

For a trade plan with entry price E and stop price S (the stop the bracket will place, after the stop buffer):

- risk fraction = |E - S| / E
- cost fraction = entry fee + taker fee + `slippageTicks` x tick / E

The entry fee is the maker fee for a limit entry, and the taker fee plus `slippageTicks` x tick / E for a market or
stop-market entry. This is the cost of the stop-out path, the worst case: a stop always exits as taker with slippage.

The trade is skipped when risk fraction < N x cost fraction. Equal passes. N is `minRiskCostMultiple`.

**Worked example** (from the issue). Default costs: maker 0.015%, taker 0.035%, 2 ticks of $0.50. At a BTC price of
$97,000 a limit entry costs 0.015% + 0.035% + 1/97,000 (0.00103%) = 0.051% on the stop-out path. N = 10 needs a stop
at least 0.5103% from the entry: 10 x ($14.55 + $33.95 + $1) = $495. A market entry costs 2 x (0.035% + 0.00103%) =
0.0721%, so N = 10 needs $699. The unit tests check these numbers by hand.

**When it acts.** When a bracket has passed every rule and is about to be queued: in `TradingLogic.determineTrades`
and in `StrategyEngine.decideTrades`, through the same `entryFilter` hook shape as the other entry filters. It only
blocks an entry. It never changes a price, a size, a stop or a target, and never cancels an order already resting.
A blocked bracket is reported once to the decision record with `uid: null`, `blockedUid`, the reason in `blocked`,
and `minRiskCost` (N, entry kind, risk fraction, cost fraction, required fraction). A kept bracket's decision record
carries `minRiskCost` too. With the filter off neither record has the field.

**What it reads.** The bracket's planned entry and stop, its entry order type, the order instrument's tick size (the
same tick the stop buffer uses) and its own parameters. All of these are fixed when the bracket is queued. The entry
kind is the one planned at that moment: a limit entry, or a market order for a confirmation entry. Since issue #179
(PR #184) a queued limit entry is no longer re-sent as a stop-market order under the spec rules, so the planned kind
is the kind that is sent. The end-to-end lookahead test runs with the filter on
(`__tests__/engine.minriskcost.lookahead.unit.test.js`).

**Inverse contracts.** The rule is stated in fractions of the entry price for both contract kinds, as the issue
fixes it, so every cost is measured against the entry price. In the settlement currency some terms are charged at
the stop price S instead, and their true share of the loss at the stop differs from the rule's by a factor of S / E or
E / S: on a linear contract the exit fee; on an inverse contract (BTC-PERPETUAL, ETH-PERPETUAL) the entry fee and the
slippage (there the exit fee is exact). For a 0.5% stop the factor is about 0.995 or 1.005, and its sign depends on
the side. The filter does not correct for it.

## The cost figures

The engine gets the fee and slippage figures as plain parameters, written by the run command only when the setting
is on: `minRiskMakerFee`, `minRiskTakerFee`, `minRiskSlippageTicks`. `scripts/backtest/run.js` takes them from the
same resolved settings the simulated broker uses (`resolveCosts`): an explicit `broker.makerFee` or `broker.takerFee`,
else the instrument's own commission (`instrumentSpec`), else the broker's default for an instrument that carries none
(`SimBroker.DEFAULT_FEES`, 0.00015 and 0.00035), and the run's `broker.slippageTicks` (default 2). A unit test builds
a `SimBroker` from the same settings and checks that it charges exactly these figures. With the setting on and any
figure missing, `TradingLogic` (constructor and `init`) and `StrategyEngine` (constructor and `evaluate`) refuse to
start.

**Default off.** `minRiskCostMultiple` absent or `null` is off. Then the normalised config, the engine parameters,
the config hash and the param hash are exactly master's (pinned in `__tests__/engine.minriskcost.unit.test.js`), and
no decision record changes. N must be a number above 0; anything else is refused.

## The values of N (fixed in the issue, from arithmetic)

The filter makes the cost of a stopped-out trade at most 1/N of R. With the course's 3R target, a strategy that wins a
fraction p of its trades and pays k in R per trade earns about 4p - 1 - k, so its break-even win rate is (1 + k) / 4:
25% with no costs.

| N | Cost at most | Break-even win rate at a 3R target |
|---|---|---|
| 5 | 0.2R | 30% |
| 10 | 0.1R | 27.5% |
| 20 | 0.05R | 26.25% |

N = 10 is the main value: it caps the cost at 0.1R, the smallest edge the plan sets out to prove
(`docs/plans/strategy-alignment-plan.md`, section 8, "Sample size"). N = 5 and N = 20 are half and double.

**Disclosure** (from the issue). Whoever chose these values had seen the one-year breadth run's median stop distances
(0.38% and 0.45% of price on the daily legs) and its mean fees in R, but no result split by stop distance. Three
values are three looks, and each run is a counted trial.

## Runs (fixed before the first run)

This section was written and committed before any real-data run of this variant.

- **Code.** Master with PR #184 (issue #179: a queued limit entry is not sent once price is inside its zone) and
  PR #161 (V08a, off here), plus this change. The numbers are after the #179 fix. (Master then gained #193; see
  "Re-run on master 24e1f15".)
- **Legs.** BTC-PERPETUAL and ETH-PERPETUAL, daily preset (HTF `1D`, ITF 60, LTF 15), every rule switch at its spec
  value (no rule key is set, so every value is the default `normaliseConfig` writes out).
- **Configurations.** Four, identical except for `minRiskCostMultiple`: off (family `zone-baseline`, portfolio
  `v13-off-2025`), 5 (`v13-n5-2025`), 10 (`v13-n10-2025`) and 20 (`v13-n20-2025`), the last three family
  `v13-cost-aware-min-risk`. Each portfolio run writes one trial per leg: eight trials. The configs are committed in
  [examples/v13-cost-aware-min-risk/](examples/v13-cost-aware-min-risk/).
- **Range.** `2024-12-01` to `2025-12-01`, the range of the merged breadth run. The issue fixes the range by one fact:
  whether the fix for #134 is on master when the runs start. It is not (PR #177 open on 2026-12-03). The full range,
  `2019-05-01` to `2025-12-01`, is issue #204, which depends on #134. The reason is run time alone, decided before any
  result of these configurations existed: full-range zone runs on the same host were stopped by a 2-hour tool limit
  after replaying about 2.0 of 3.4 million bars, with no result, and a full run was projected at about 5 hours. The
  end is the holdout boundary; nothing reads the holdout.
- **Costs.** The defaults: `fillRule` `trade_through`, 2 ticks of penetration and slippage, `pessimistic` same-bar
  mode, resting limits fill at their own price. Fees are each instrument's own commission: maker 0.00015 and taker
  0.00035 for both (BTC-PERPETUAL from the broker's defaults, ETH-PERPETUAL from its fetched `instrument.json`). Funding
  from each instrument's fetched `funding.csv`.
- **Equity.** 1 BTC and 1 ETH (research default, as in the breadth run).
- **Risk limits.** On, as in every backtest; the run config cannot set them ([risk-limits.md](risk-limits.md)).
- **What is reported**, per leg and per configuration:
  - from the run log's `RISK LIMIT` lines: the halt (which limit, the date, equity) and the pauses;
  - the first and last entry dates and the number of trades with an R multiple;
  - for the trades the run made ("kept"): mean R before costs (gross P&L over planned risk), fees in R, net mean R
    with its 95% weekly block-bootstrap interval and the smallest edge the count can tell from zero (the run's
    `summary.md`), and how many entries filled as taker (the ledger's entry fills);
  - "removed": the off run's trades that the rule would have blocked at that N, found by applying the same function
    (`minRiskCost.check`) to each off-run trade's planned entry and stop (from its bracket uid), its planned entry kind
    (its decision record's `entryMode`: `limit` is a limit entry, `confirmation` a market one), the leg's tick and
    the costs above. For them: the count and the mean R before and after costs.
  - The kept trades of an N run and the off run's trades that would be kept are not the same trades: once a trade
    is removed, the one position at a time and the risk limits let later trades differ, and a run that halts later
    trades longer. Each comparison says which period each side covers.
- A failed or repeated run stays in the ledger and is named in the pull request. Nothing is tuned or re-run with
  other settings.

## Re-run on master 24e1f15 (fixed before the re-run)

This section was written and committed before the re-run. While the runs below were being reviewed, master gained
PR #207 (24e1f15, issue #193: one bracket per zone pair; a queued or resting bracket keeps its score only while it
holds), an engine behaviour change. Trials run before it are not comparable with later ones. So the four
configurations are run again, unchanged, on this branch merged with 24e1f15:

- The same four committed configs, the same range, costs, legs and families. The only difference is the portfolio id,
  given with `--run-id` because a run id is never reused: `v13-off-2025-m193`, `v13-n5-2025-m193`,
  `v13-n10-2025-m193`, `v13-n20-2025-m193`.
- Eight more trials. The first eight stay in the ledger, finished, and are reported below as made before #193.
- The values of N are not changed after seeing the first results. Each value has now been run on two engine versions:
  six looks at N, all counted.
- The same reporting as above. The re-run's tables replace the first run's as the variant's result; the first run's
  stay, labelled, in their own section.

## Results on master 24e1f15 (the variant's result)

Four portfolio runs, as fixed above, on commit 01836b7 (this branch merged with master 24e1f15), made on 2026-12-03.
They wrote eight trials, all finished, none failed or repeated: records 17 to 32 of
`eval/trials/v13-cost-aware-min-risk.jsonl`. Every `started` record shows a clean tree at 01836b7. The run manifests
say `dirty: true` because the ledger file, tracked since the first runs were committed, had been appended to by the
runs themselves when each manifest was written. Every leg replayed the same 525,600 1-minute bars. The figures are
derived as described under "Results before #193" below. Master merged into this branch after these runs (through
06b2f61) changes no rule or order code these runs use with their settings: V03 (#178), V02 (#159) and V04 (#183) are
each off unless set, and #134's bounded bar maps (PR #177) state that they change no result. The runs were not
repeated. With V02 and V04 merged, V13 is the third filter in the same hook (slow trend, then funding, then minimum
risk); a run with more than one on is a different configuration from these.

### Per leg

| Config | Leg | Trades | Entries | Halt (drawdown) | Pauses | Gross R | Fees R | Net R | 95% interval | Smallest edge |
|---|---|---|---|---|---|---|---|---|---|---|
| off | BTC | 67 | 2024-12-20 to 2025-03-22 | 2025-03-22, 15.33%, equity 1.020 BTC | 5 loss-streak | 0.109 | 0.226 | -0.117 | -0.434 to 0.295 | 0.649 |
| off | ETH | 41 | 2024-12-16 to 2025-01-24 | 2025-01-25, 15.51%, equity 0.855 ETH | 5 loss-streak, 2 daily-loss | -0.374 | 0.166 | -0.540 | -0.977 to -0.128 | 0.655 |
| N = 5 | BTC | 48 | 2024-12-20 to 2025-04-06 | 2025-04-06, 15.52%, equity 1.007 BTC | 4 loss-streak | 0.176 | 0.114 | 0.062 | -0.274 to 0.563 | 0.741 |
| N = 5 | ETH | 34 | 2024-12-19 to 2025-04-02 | 2025-04-02 (a trade open), 15.03%, equity 0.866 ETH | 5 loss-streak, 1 daily-loss | -0.243 | 0.100 | -0.342 | -0.903 to 0.321 | 0.898 |
| N = 10 | BTC | 19 | 2024-12-31 to 2025-04-08 | none | 3 loss-streak | -0.249 | 0.070 | -0.317 | -0.964 to 0.298 | 1.038 |
| N = 10 | ETH | 31 | 2024-12-19 to 2025-06-04 | 2025-06-04 or 05 (a trade open), 15.05%, equity 0.855 ETH | 3 loss-streak | -0.482 | 0.067 | -0.549 | -0.943 to -0.084 | 0.721 |
| N = 20 | BTC | 3 | 2025-03-03 to 2025-04-22 | none | none | 0.377 | 0.037 | 0.340 | -1.037 to 1.028 | 7.110 |
| N = 20 | ETH | 5 | 2024-12-19 to 2025-07-09 | none | 1 loss-streak | -1.003 | 0.040 | -1.041 | -1.045 to -1.037 | (not meaningful) |

No entry filled as taker (0 of 248 entry fills); every planned entry was a limit entry. The N = 20 ETH interval and
smallest edge rest on five trades that all lost about 1.04R, so they say nothing.

### Pooled (BTC and ETH)

| Config | Trades | Gross R | Fees R | Net R | 95% interval | Smallest edge |
|---|---|---|---|---|---|---|
| off | 108 | -0.075 | 0.203 | -0.277 | -0.532 to -0.007 | 0.471 |
| N = 5 | 82 | 0.002 | 0.108 | -0.106 | -0.442 to 0.267 | 0.532 |
| N = 10 | 50 | -0.394 | 0.068 | -0.461 | -0.784 to -0.208 | 0.580 |
| N = 20 | 8 | -0.486 | 0.039 | -0.523 | -1.043 to 0.201 | 1.661 |

### The off run's trades, split by the rule

The off run's 108 trades classified with the rule at each N, in the off run's period (BTC to 2025-03-22, ETH to
2025-01-24). They are not the trades the N runs made.

| N | Removed | Removed: gross R | Removed: net R | Would be kept | Kept: gross R | Kept: net R |
|---|---|---|---|---|---|---|
| 5 | 51 (BTC 34, ETH 17) | -0.203 | -0.521 | 57 | 0.040 | -0.059 |
| 10 | 88 (BTC 57, ETH 31) | -0.050 | -0.284 | 20 | -0.183 | -0.247 |
| 20 | 105 (BTC 65, ETH 40) | -0.087 | -0.295 | 3 | 0.376 | 0.338 |

### What it shows

- **No configuration shows an edge.** No interval of net mean R lies above zero. Four lie below it: the off pool
  (-0.532 to -0.007), off ETH, N = 10 ETH and the N = 10 pool (-0.784 to -0.208). The best figure, N = 5 on BTC
  (+0.062R over 48 trades), is far below the smallest edge its count can show (0.741R).
- **Halts.** Off and N = 5 were halted by the drawdown limit on both legs, N = 10 on ETH. Under the go/no-go rules a
  halt in a test window fails the candidate. N = 10 BTC (19 trades) and N = 20 (8 trades in all) were not halted,
  and none of them made money.
- **The filter does what it states on costs.** Fees fell from 0.203R a trade (off, pooled) to 0.108R, 0.068R and
  0.039R, under the caps of 0.2R, 0.1R and 0.05R.
- **Removing the cost did not leave a gross result clearly above zero.** Pooled gross mean R was -0.075 with the
  filter off, +0.002 at N = 5 (about zero), and -0.394 and -0.486 at N = 10 and 20.
- **The split of the off run is not evidence for the filter.** At N = 5 the trades the rule would remove were worse
  than those it would keep (net -0.521R against -0.059R), but the kept group still lost; at N = 10 the two groups were
  alike (-0.284R and -0.247R). The N runs did not trade those groups: once a trade is removed, the one position at a
  time, the zone-pair queue and the risk limits change what comes after.
- **Different periods.** Off traded to 2025-03-22 (BTC) and 2025-01-24 (ETH); N = 5 to 2025-04-06 and 2025-04-02;
  N = 10 to 2025-04-08 and 2025-06-04; N = 20 to 2025-04-22 and 2025-07-09. "It halted later" is not "it was better
  per trade", and no comparison above removes that difference.
- **Removing trades removes what can be proved.** N = 10 keeps 50 pooled trades and can only tell an edge of 0.58R
  from zero; N = 20 keeps 8. The plan's 0.1R needs about 1,250 trades.
- **Against the first run.** The first run (below, before #193) points the same way: no edge, halts, fees cut as
  stated, gross not positive. Its numbers differ and are not comparable with these.

The off configuration here is master 24e1f15's zone rules, a different engine from earlier zone baselines and from
the PR #157 breadth run (see [backtest-portfolio.md](backtest-portfolio.md)).

The filter reports one blocked record per distinct bracket uid. A setup's stop buffer moves with the ATR as bars
close, so the same setup is re-planned with a new uid many times: the N runs hold 2,028 to 5,298 blocked records per
leg in `decisions.json`. They are reporting only; the trade log never joins them to an order.

## Results before #193 (not comparable with later runs)

Four portfolio runs, as fixed above, on commit cc22b97 (the pre-registration commit, clean tree), made on
2026-12-03. They wrote eight trials, all finished, none failed or repeated: `eval/trials/v13-cost-aware-min-risk.jsonl`
(a `started` and a `finished` record each). Nothing else was run on real data in this task. Every leg replayed the
same 525,600 1-minute bars.

Where the figures come from: trades with an R multiple, net mean R, its 95% weekly block-bootstrap interval and the
smallest edge the count can tell from zero at 80% power are each run's `metrics.json` and the portfolio's
`summary.md` (the `finished` records carry the same trade counts and mean R). Gross R (gross P&L over the planned
risk) and fees in R are means over each run's `tradelog.csv`. Taker entries are the ledger's entry fills with
`liquidity: taker`. Halts and pauses are the run logs' `RISK LIMIT` lines; a halt is dated by the ledger fill whose
equity it names, or, when it fired while a trade was open, by that trade (the replay-progress lines around the halt
agree in every case).

### Per leg

| Config | Leg | Trades | Entries | Halt (drawdown) | Pauses | Gross R | Fees R | Net R | 95% interval | Smallest edge |
|---|---|---|---|---|---|---|---|---|---|---|
| off | BTC | 91 | 2024-12-20 to 2025-03-21 | 2025-03-21, 15.40%, equity 1.040 BTC | 4 loss-streak | 0.137 | 0.203 | -0.063 | -0.312 to 0.319 | 0.544 |
| off | ETH | 43 | 2024-12-15 to 2025-01-11 | 2025-01-11, 15.12%, equity 0.895 ETH | 6 loss-streak, 4 daily-loss | -0.308 | 0.192 | -0.500 | -1.121 to 0.219 | 0.977 |
| N = 5 | BTC | 64 | 2024-12-20 to 2025-03-28 | 2025-03-28, 15.08%, equity 1.007 BTC | 4 loss-streak | 0.134 | 0.117 | 0.021 | -0.270 to 0.450 | 0.620 |
| N = 5 | ETH | 80 | 2024-12-19 to 2025-05-20 | 2025-05-20, 15.11%, equity 0.942 ETH | 8 loss-streak, 5 daily-loss | 0.074 | 0.100 | -0.026 | -0.504 to 0.494 | 0.721 |
| N = 10 | BTC | 24 | 2024-12-31 to 2025-04-09 | 2025-04-09, 15.26%, equity 0.924 BTC | 3 loss-streak | -0.276 | 0.065 | -0.335 | -0.923 to 0.344 | 0.941 |
| N = 10 | ETH | 54 | 2024-12-19 to 2025-06-22 | 2025-06-22, 15.06%, equity 0.855 ETH | 5 loss-streak, 3 daily-loss | -0.226 | 0.067 | -0.293 | -0.758 to 0.183 | 0.684 |
| N = 20 | BTC | 6 | 2025-01-17 to 2025-04-22 | none | none | -0.312 | 0.037 | -0.348 | -1.042 to 0.732 | 2.356 |
| N = 20 | ETH | 6 | 2024-12-19 to 2025-07-09 | none | 1 loss-streak | -1.003 | 0.040 | -1.042 | -1.045 to -1.038 | (not meaningful) |

"Trades" are trades with an R multiple; "Entries" the first and last entry dates. No entry in any run filled as
taker (0 of 368 entry fills): every planned entry was a limit entry, and since #179 a limit entry is not re-sent as a
stop-market order. The N = 20 ETH interval and smallest edge rest on six trades that all lost about 1.04R: the
bootstrap has nothing to resample, so they say nothing.

### Pooled (BTC and ETH)

| Config | Trades | Gross R | Fees R | Net R | 95% interval | Smallest edge |
|---|---|---|---|---|---|---|
| off | 134 | -0.006 | 0.200 | -0.203 | -0.495 to 0.110 | 0.436 |
| N = 5 | 144 | 0.100 | 0.108 | -0.005 | -0.358 to 0.371 | 0.524 |
| N = 10 | 78 | -0.241 | 0.066 | -0.306 | -0.642 to 0.021 | 0.502 |
| N = 20 | 12 | -0.657 | 0.039 | -0.695 | -1.043 to -0.086 | 1.051 |

### The off run's trades, split by the rule

The off run's 134 trades classified with the rule at each N (as defined above). These are the same trades, in the off
run's period (BTC to 2025-03-21, ETH to 2025-01-11). They are not the trades the N runs made.

| N | Removed | Removed: gross R | Removed: net R | Would be kept | Kept: gross R | Kept: net R |
|---|---|---|---|---|---|---|
| 5 | 59 (BTC 39, ETH 20) | -0.312 | -0.624 | 75 | 0.236 | 0.128 |
| 10 | 115 (BTC 78, ETH 37) | -0.098 | -0.319 | 19 | 0.552 | 0.500 |
| 20 | 131 (BTC 88, ETH 43) | -0.014 | -0.215 | 3 | 0.377 | 0.340 |

### What it shows

- **No configuration shows an edge.** Every interval of net mean R includes zero, except the N = 20 pool, which lies
  below zero on 12 trades. The best figure, N = 5 on BTC (+0.021R over 64 trades), is far below the smallest edge its
  count can show (0.620R).
- **Every configuration that traded much was halted.** Off, N = 5 and N = 10 were halted by the drawdown limit on both
  legs. Under the go/no-go rules a halt in a test window fails the candidate. N = 20 was not halted, but it made only
  six trades a leg in the year, and lost on them.
- **The filter does what it states on costs.** Fees fell from 0.200R a trade (off, pooled) to 0.108R, 0.066R and
  0.039R, under the caps of 0.2R, 0.1R and 0.05R.
- **Removing the cost did not leave a gross result clearly above zero.** Gross mean R was about zero with the filter
  off (-0.006), +0.100 at N = 5 (net -0.005) and negative at N = 10 and N = 20. The rules' trouble here is not only
  fees.
- **The split of the off run is not evidence for the filter.** In the off run, the trades the rule would remove were
  worse than those it would keep at every N (for N = 5, net -0.624R against +0.128R). But the N runs did not trade
  those kept trades: once a trade is removed, the one position at a time and the risk limits change what comes after.
  The N = 5 run made 144 trades over a longer period, and its net mean R was -0.005. The would-be-kept groups are 75,
  19 and 3 trades, chosen after the fact, from one look each.
- **Different periods.** The off run's legs stopped trading on 2025-03-21 (BTC) and 2025-01-11 (ETH), N = 5's on
  2025-03-28 and 2025-05-20, N = 10's on 2025-04-09 and 2025-06-22. A configuration that halted later traded a longer
  and different stretch of the year. "It halted later" is not "it was better per trade", and no comparison above
  removes that difference.
- **Removing trades removes what can be proved.** N = 10 keeps 78 pooled trades and can only tell an edge of 0.5R from
  zero; N = 20 keeps 12. The plan's 0.1R needs about 1,250 trades.

The off configuration of this first run is master after #179 (PR #184) and before #193.

## Full research range (issue #204, fixed before the first run)

Fixed on 2026-12-04, before any full-range run of this variant. No code and no parameter changes: the four committed
configs in [examples/v13-cost-aware-min-risk/](examples/v13-cost-aware-min-risk/), with only the range changed and
the portfolio ids `v13-off-full`, `v13-n5-full`, `v13-n10-full` and `v13-n20-full`. Eight trials, two per portfolio
run. Code: master e874e56 (with PRs #177, #184 and #207) plus this documentation commit. The same reporting as
"Runs" above.

- **Range.** The shared `from` is `2019-05-01` and `to` is `2025-12-01`, the holdout boundary. The ETH leg has its
  own `"from": "2019-06-17"`. Reason, from data availability alone: the daily preset loads 93 days of history before
  `from`, so a 2019-05-01 start needs ETH 1-minute data from 2019-01-27 08:00 UTC, but the fetched ETH-PERPETUAL data
  starts at 2019-03-14 13:03 UTC (`first_bar_ms` in its manifest), and the run command refuses the leg (`Warm-up data
  too short`). 2019-06-17 is the earliest `from` whose warm-up (from 2019-03-15 08:00 UTC) fits. A first attempt with
  2019-06-16 (read from the first file's start, midnight, not the first bar) was refused by the same check before any
  leg ran, for all four configurations: no trial, no run folder, no result. No ETH full-range result of any
  configuration existed when this was fixed. The BTC leg keeps 2019-05-01. So the two legs' weeks overlap only from
  2019-06-17, and the pooled figures before then are BTC alone.

- **The shared baseline.** The off run's BTC leg has the same config hash (`9077656d…`) and parameter hash
  (`383fcc92…`) on e874e56 as the reversal run of issue #187 (`tr_a19c7420c61d42a2`). It is run again anyway,
  because the pooled figures come only from one portfolio run of both legs (`npm run backtest:portfolio` pools the
  legs it ran). It counts as one more trial. The off run's ETH leg (`adbee39f…`) has no earlier full-range trial.
  (Corrected after the run: this line first gave `656f72a6…`, the hash of the refused 2019-06-16 ETH config; the
  2019-06-17 config that ran is `adbee39f…`, as its trial record shows. No setting changed.)
- **Run time.** One full-range BTC zone run took 470 s on this host after PR #177 (issue #187). A portfolio run
  replays its legs in order. Each run has a 6-hour cap; a run stopped by it stays in the ledger as abandoned.
- **Halts.** For each leg and configuration, the halt line is quoted from the run log, with its limit and date.

### How the full-range runs were made

The four configs, exactly as run, are committed beside the one-year ones:
[examples/v13-cost-aware-min-risk/](examples/v13-cost-aware-min-risk/) `off-full.portfolio.json`,
`n5-full.portfolio.json`, `n10-full.portfolio.json` and `n20-full.portfolio.json`. Each leg's config hash is in its
trial's `started` record (`config_hash`); the off run's BTC leg is
`9077656dde795d43cf890c12c403986145402a154349aa107597cdad82d12856`. From the repo root, with the BTC-PERPETUAL and
ETH-PERPETUAL data fetched under `data/` ([backtest-portfolio.md](backtest-portfolio.md)), for each config:

```bash
node --max-old-space-size=12000 scripts/backtest/portfolio.js \
  --config docs/examples/v13-cost-aware-min-risk/off-full.portfolio.json > "$CFG/off-full.log" 2>&1
```

`$CFG` is any folder outside the repo (`export CFG=<folder>`): the run command refuses a working tree with untracked
files that are not git-ignored, so the log must not sit in it. Each portfolio run writes one folder per leg and a
pooled folder under `runs/` (git-ignored), and one trial per leg to the ledger. Per-leg figures come from each leg's
`report.md`, `metrics.json` and `tradelog.csv`; pooled figures from `runs/<id>-pooled/summary.md`; halts and pauses
from the log's `RISK LIMIT` lines, which follow the leg's `[portfolio] leg <n>` progress lines. The runs were wrapped
in a watchdog outside the repo that would send `SIGTERM` after 6 hours; it never fired, and each run took 910 to 964 s
(the two legs' `wall_seconds` added), so a rerun needs no watchdog. `--max-old-space-size=12000` lets Node use up to
about 12 GB of memory. When the runs were made, identical copies of the four configs sat in `$CFG` and were passed
to `--config`; they were committed here after the runs, byte for byte (the same config hashes). To reproduce, run at
master after this pull request: the code merged since e8dcf03 adds variants that are off unless a config sets them.
The check is each leg's `ledger_sha256` in its `finished` record: a different hash means that the data, the code or
the config differs.

**Data.** Fetch both instruments with `npm run fetch:deribit -- --instrument <BTC-PERPETUAL or ETH-PERPETUAL>
--resolution 1 --to 2025-12-01` ([data.md](data.md)). The runs read data manifests with sha256
`6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1` (BTC-PERPETUAL) and
`eb267d43af8421857c293f10c97f9a33c3f13fdbc5f877dcd5a57af8a40a0f73` (ETH-PERPETUAL), recorded as
`data.manifest_sha256` in each trial's `started` record. Compare them with
`shasum -a 256 data/deribit/<instrument>/1/manifest.json`; if a hash differs, the results will not match.

The split of the off run's trades comes from this script, saved as `$CFG/split.js` and run from the repo root after
the off run (`node "$CFG/split.js"`):

```js
const fs = require('fs');
const path = require('path');
const minRisk = require(path.resolve('src/engine/minriskcost.js'));
const csv = (f) => {
    const [head, ...rows] = fs.readFileSync(f, 'utf8').trim().split('\n').map(l => l.split(','));
    return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]]))).filter(t => t.r_multiple !== '');
};
const mean = (ts, f) => (ts.reduce((a, t) => a + f(t), 0) / ts.length).toFixed(3);
const net = t => +t.r_multiple;
const gross = t => +t.r_multiple + +t.fees_r - +t.funding_r;
const legs = [['01-BTC-PERPETUAL-daily', 'BTC', 0.5], ['02-ETH-PERPETUAL-daily', 'ETH', 0.05]];
for (const n of [5, 10, 20]) {
    const p = {minRiskCostMultiple: n, minRiskMakerFee: 0.00015, minRiskTakerFee: 0.00035, minRiskSlippageTicks: 2};
    const out = {removed: [], kept: []};
    for (const [suffix, leg, tickSize] of legs) {
        const dir = `runs/v13-off-full-${suffix}`;
        const mode = {};
        JSON.parse(fs.readFileSync(`${dir}/decisions.json`, 'utf8')).forEach((d) => {
            if (d.uid) mode[d.uid] = d.entryMode;
        });
        for (const t of csv(`${dir}/tradelog.csv`)) {
            const entryKind = mode[t.uid] === 'confirmation' ? 'market' : 'limit';
            const c = minRisk.check({entry: +t.planned_entry, stop: +t.planned_stop, entryKind, tickSize}, p);
            out[c.blocked ? 'removed' : 'kept'].push(Object.assign({leg}, t));
        }
    }
    const r = out.removed;
    const count = leg => r.filter(t => t.leg === leg).length;
    console.log(`N=${n} removed ${r.length} (BTC ${count('BTC')}, ETH ${count('ETH')})`,
        `gross ${mean(r, gross)} net ${mean(r, net)} | kept ${out.kept.length} gross ${mean(out.kept, gross)}`,
        `net ${mean(out.kept, net)}`);
}
```

Its output:

```text
N=5 removed 44 (BTC 5, ETH 39) gross -0.050 net -0.253 | kept 44 gross -0.382 net -0.451
N=10 removed 69 (BTC 12, ETH 57) gross -0.176 net -0.335 | kept 19 gross -0.362 net -0.414
N=20 removed 86 (BTC 21, ETH 65) gross -0.198 net -0.336 | kept 2 gross -1.006 net -1.040
```

### Results, full range (issue #204)

Four portfolio runs, as fixed above, on commit e8dcf03 (master e874e56 plus the documentation commit above), made on
2026-12-04. Eight trials, all finished with a clean tree, none failed: `eval/trials/v13b-min-risk-cost-full-range.jsonl`.
BTC legs replay 2019-05-01 to 2025-12-01, ETH legs 2019-06-17 to 2025-12-01. Figures as described under "Results
before #193" above; the off run's trades are split by the rule with `minRiskCost.check`, as fixed under "Runs".
Measured on one machine, not reproduced by CI. Not one table with the one-year results, which cover another period.

**Every leg of every configuration was halted by the drawdown limit.** Each log has exactly one `RISK LIMIT |
drawdown` line per leg and no other halt. The halt follows the leg's last exit; no trade was open at the end of any
leg. Under the go/no-go rules a halt in a test window fails the candidate.

| Config | Leg | Trades | Entries | Halt (drawdown, after the exit on) | Pauses logged | Gross R | Fees R | Net R | 95% interval | Smallest edge |
|---|---|---|---|---|---|---|---|---|---|---|
| off | BTC | 23 | 2019-06-04 to 2019-07-22 | 2019-07-22, 15.23%, equity 0.872 BTC | 2 loss-streak, 1 daily-loss | -0.490 | 0.104 | -0.593 | -0.954 to -0.039 | 0.849 |
| off | ETH | 65 | 2019-06-28 to 2019-09-15 | 2019-09-15, 15.06%, equity 0.909 ETH | 5 loss-streak, 1 daily-loss | -0.119 | 0.147 | -0.266 | -0.766 to 0.172 | 0.679 |
| N = 5 | BTC | 39 | 2019-06-10 to 2019-08-17 | 2019-08-17, 15.03%, equity 0.852 BTC | 3 loss-streak, 2 daily-loss | -0.369 | 0.085 | -0.451 | -0.808 to 0.021 | 0.681 |
| N = 5 | ETH | 66 | 2019-06-28 to 2020-02-13 | 2020-02-14, 15.44%, equity 0.996 ETH | 6 loss-streak | 0.068 | 0.060 | 0.012 | -0.492 to 0.587 | 0.781 |
| N = 10 | BTC | 28 | 2019-06-12 to 2019-11-22 | 2019-11-22, 15.70%, equity 0.852 BTC | 4 loss-streak, 1 daily-loss | -0.537 | 0.058 | -0.591 | -0.976 to -0.171 | 0.713 |
| N = 10 | ETH | 66 | 2019-06-28 to 2021-03-01 | 2021-03-01, 15.02%, equity 0.932 ETH | 4 loss-streak | -0.057 | 0.043 | -0.097 | -0.413 to 0.318 | 0.606 |
| N = 20 | BTC | 18 | 2019-06-28 to 2021-02-23 | 2021-02-23, 15.01%, equity 0.850 BTC | 3 loss-streak | -0.896 | 0.035 | -0.926 | -1.040 to -0.746 | 0.223 |
| N = 20 | ETH | 26 | 2020-09-05 to 2021-06-25 | 2021-06-25, 15.10%, equity 0.851 ETH | 4 loss-streak | -0.621 | 0.030 | -0.649 | -0.969 to -0.339 | 0.624 |

The off run's BTC leg is the shared baseline's configuration (issue #187, `tr_a19c7420c61d42a2`), run again here so
the pooled figures come from one portfolio run; its broker ledger is byte-identical to the baseline's (`8919bd1c…`).
No entry filled as taker (0 of 331 entry fills).

| Config | Pooled trades | Net R | 95% interval | Smallest edge |
|---|---|---|---|---|
| off | 88 | -0.352 | -0.721 to -0.004 | 0.527 |
| N = 5 | 105 | -0.160 | -0.520 to 0.284 | 0.579 |
| N = 10 | 94 | -0.244 | -0.497 to 0.049 | 0.474 |
| N = 20 | 44 | -0.762 | -0.960 to -0.570 | 0.376 |

The smallest-edge figures for N = 20 BTC (0.223 R on 18 trades) and the N = 20 pool (0.376 R on 44) are small
because almost every one of those trades lost about 1 R, so the spread of R is small. They are not evidence of
power, like the one-year N = 20 ETH figure above that the page marks as not meaningful.

**The off run's trades, split by the rule** (in the off run's periods, BTC to 2019-07-22 and ETH to 2019-09-15; not
the trades the N runs made):

| N | Removed | Removed: gross R | Removed: net R | Would be kept | Kept: gross R | Kept: net R |
|---|---|---|---|---|---|---|
| 5 | 44 (BTC 5, ETH 39) | -0.050 | -0.253 | 44 | -0.382 | -0.451 |
| 10 | 69 (BTC 12, ETH 57) | -0.176 | -0.335 | 19 | -0.362 | -0.414 |
| 20 | 86 (BTC 21, ETH 65) | -0.198 | -0.336 | 2 | -1.006 | -1.040 |

**What it shows.**

- **No configuration shows an edge before its first drawdown halt.** Every leg stopped at a halt; the last leg of
  each configuration stopped on 2019-09-15 (off), 2020-02-14 (N = 5), 2021-03-01 (N = 10) and 2021-06-25 (N = 20),
  and no run traded after 2021-06-25. Within those windows no interval of net mean R lies above zero; the off pool and
  the N = 20 pool lie below it. The best figure, N = 5 on ETH (+0.012 R over 66 trades), is far inside the smallest
  edge its count can show (0.781 R).
- **Every configuration fails under the go/no-go rules** (the halts, above).
- **Fees fell as the rule states:** from 0.104 R (BTC) and 0.147 R (ETH) a trade with the filter off to 0.035 R and
  0.030 R at N = 20. Gross R stayed below zero on every leg except N = 5 ETH (+0.068 R).
- **The split is not evidence for the filter.** At every N the trades the rule would keep did worse than the ones it
  would remove, before and after costs.
- **Different periods.** The N runs traded longer before their halts (N = 20 into 2021), so the configurations cover
  different stretches; "halted later" is not "better per trade".
- **What the full range adds.** Unlike the zone-baseline runs, some N runs traded into 2020 and 2021, and none of
  those years made money net (results by year in each leg's `report.md`). It does not cover the range: every leg
  stopped at a halt by mid-2021 at the latest.

## Limits

- Zone entries filling as taker (issue #179) do not arise here: #179's fix (PR #184) is in the code these runs used,
  and no entry filled as taker. Results made before that fix are not comparable.
- Few market regimes, two instruments that move together. The one-year runs cover 2024-12 to 2025-12; the full-range
  runs (issue #204) were set for 2019-05 (ETH 2019-06-17) to 2025-12 but each leg stopped at its first drawdown halt,
  the last on 2021-06-25, so 2021-07 to 2025-11 is untested by them and no result here is out of sample. The pooled
  intervals resample whole weeks but do not remove the dependence between BTC and ETH, so they are narrower than the
  evidence: a pooled interval below zero is weaker than it reads.
- The risk limits end a run at its first drawdown halt. Every figure, one-year or full-range, is the figure up to the
  halt. Under the go/no-go rules a halt in a test window fails the candidate.
- Removing trades shrinks the sample: the smallest edge a run can prove grows as the count falls. A filter that keeps
  few trades can look better per trade and prove nothing.
- Three values of N are three looks at the same data. Each was run on two legs in three run sets (one year before
  #193, one year after it, and the full range at e8dcf03): 3 x 2 x 3 = 18 counted trials of the filter on, besides
  2 x 3 = 6 of the off configuration (`eval/trials/v13-cost-aware-min-risk.jsonl` and
  `eval/trials/v13b-min-risk-cost-full-range.jsonl`).
- The inverse-contract approximation above (a factor E / S).
- It filters the reversal trades of `TradingLogic.determineTrades` only. Variant V03's break trades
  (`zoneTradeMode: "break_retest"`) take another path, so the run command refuses the two settings together.
- Not live: the bot is not deployed and this adds no live order path. The filter is off unless a config sets it.
