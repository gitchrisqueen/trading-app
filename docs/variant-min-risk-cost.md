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
fixes it. On a linear contract the loss at the stop and the fees are exactly these fractions of the entry notional.
On an inverse contract (BTC-PERPETUAL, ETH-PERPETUAL) the coin value of the loss and of the exit fee is measured at
S, not E, so the true ratio differs by a factor E / S: about 1.005 for a 0.5% stop. The filter does not correct for
it.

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
  PR #161 (V08a, off here), plus this change. The numbers are after the #179 fix.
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

## Results

To be filled in from the runs above.

## Limits

- One year, one market regime, two instruments that move together. It cannot show whether a result holds in other
  years (issue #204) or out of sample.
- The risk limits end a run at its first drawdown halt. A "one-year" figure is the figure up to the halt. Under the
  go/no-go rules a halt in a test window fails the candidate.
- Removing trades shrinks the sample: the smallest edge a run can prove grows as the count falls. A filter that keeps
  few trades can look better per trade and prove nothing.
- Three values of N are three looks at the same data; each is a counted trial.
- The inverse-contract approximation above (a factor E / S).
- Not live: the bot is not deployed and this adds no live order path. The filter is off unless a config sets it.
