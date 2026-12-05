# Forward test of the funding-carry strategy on Deribit's test network: pre-registration

Issue #72 (T27). The go/no-go test ([preregistration.md](preregistration.md)) ended with one strategy passing its bar:
the funding-carry benchmark, judged on its hedged days ([verdict](../reports/2026-12-05-go-no-go-verdict.md)). On
2026-12-05 the owner chose the next stage: pre-register a bar for the **whole account**, then run carry on Deribit's
test network for at least four weeks as a blind forward test. Real-money trading stays off until this test passes and
the owner decides.

This document is written before any code for the test exists and before any order. It fixes what runs, which series
decides, how long the test lasts, when it may stop, the pass bar, and the sentence for every outcome. Writing it placed
no order, used no API key and read only Deribit's public API (`public/` methods, no account).

## The answer in short

- **Carry can be run on the test network as a set of decisions and orders, but not as a profit-and-loss test.** The
  test network lists the same BTC-PERPETUAL contract as the main market (inverse, 10 USD contracts, 0.5 USD tick), takes
  market orders, and holds BTC as collateral, which is all the hedge needs. But its funding is a different series. Over
  8,550 common hours (2025-12-10 to 2026-12-05) the hourly funding rates of the two markets have a correlation of 0.05,
  and the carry rule run on each would have been in the same state (short or flat) on 151 of 338 days. Its fees differ
  too: taker 0.05001% on the test network, 0.035% on the main market and in the frozen config. A whole-account return
  measured on the test-network account would mostly measure the test network's funding.
- **The closest faithful version** (section 1.4): the runner reads the **main market's** public funding (the data the
  rule was built and judged on) and places its orders on the test network. The decision is the account **restated** at
  main-market prices, funding and the frozen fees, built from the live runner's own decisions and fill times. The raw
  test-network account is reported every day beside it. This is a proposal: **the owner decides it before the first
  order** (section 8, decision O1).
- **What decides:** whole-account equity in USD and in BTC, every day, including flat days, every fill and every cost
  (section 2). The hedged-day series of the go/no-go test is reported beside it and decides nothing.
- **How long:** at least 8 weeks (56 days); then it ends at the first daily point after a completed round trip; hard
  cap 26 weeks (182 days). In the current funding regime it will most likely run the full 26 weeks (section 3.1). No
  stop for success. Early stops only on the risk limits and operational failures of section 3.
- **The pass bar** (section 4) checks five things. F1: the live decisions are the frozen rule's. F2 and F3: the
  restated account's return and drawdown agree with the frozen backtest replayed over the same weeks, within a tolerance
  fixed here; these check the live runner, not carry's economics. F4: the income net of every cost is at least 0. F5:
  the whole-account drawdown is at most 30%, in USD and in BTC. Execution checks E1 to E4 also apply. F5 depends mostly
  on BTC's path: replaying the rule, it would have failed on 34.4% of out-of-sample windows and on none in the
  holdout year (section 4.2), and such a fail is reported as a market-path fail.
- **Before the test can start**, a live carry runner, its ledger, its risk limits, a liveness watcher, a flatten
  command, a holdout-guard purpose for the post-test read and an evaluation command must be built (section 9). From
  #72's checklist, #313 must land first, and #331 only if the runner subscribes to a channel. The rest belong to the
  zone engine and are not exercised by this test (section 5.4).

## 1. What runs

### 1.1 The rule, as frozen

The rule is the funding-carry benchmark of [benchmark-carry.md](../benchmark-carry.md), with every parameter at its
default (`"carry": {}`), exactly as the G2 finalist ran:

| Item | Frozen value | Where it is fixed |
|---|---|---|
| Config | `backtests/go-no-go/g2-carry.run.json`, sha256 `ffd3d0c8455586a8d29f78414c323fdf7a1edc9644676fc5ef86c5440d7a3f07` | the same bytes at the freeze merge `05736f0` and on master at `3f2bc94` (`git show <commit>:<path> \| sha256sum`) |
| Rule code | `src/strategies/carry.js` sha256 `7f54ba85f36001fe5343901d841ab9170e15f835bda6bbe433a540f5e1f2968e`; `src/strategies/tsmom.js` (sizing and rebalance functions carry imports) sha256 `07994e6e82e200af33bc9b7801d1e8802cfb46df83bf5c765c2fbda717ee5fec` | byte-identical at `05736f0` and `3f2bc94` |
| Instrument | BTC-PERPETUAL (inverse: size in USD, margin, P&L, fees and funding in BTC) | config |
| Decision | once a day at 08:00 UTC, the close of Deribit's daily bar | benchmark-carry.md, "The rule" |
| Signal | mean hourly `interest_1h` over the last 7 days (rows with `t - 7 days < time_ms <= t`), times 24 x 365; a day with under 90% of the 168 hours known is skipped and the position kept | `lookbackDays` 7, `annualisationDays` 365, `minCoverage` 0.9 |
| State | flat goes short above 0.05 (5% a year); short stays short above 0, else goes flat; never long | `entryThresholdAnnualised` 0.05, `exitThresholdAnnualised` 0 |
| Size | short `1 x equity x price` USD (equity in BTC, price the daily close), rounded down to whole 10 USD contracts | `weight` 1 |
| Rebalance | trade only on a change of state, or when target and position differ by more than 10% of one equity's worth | `rebalanceBand` 0.1 |
| Order | one market order for the difference | benchmark-carry.md, "The rule", item 5 |
| Costs in the backtest | taker 0.035%, maker 0.015%, 2 ticks of slippage per market order, funding from history | config `broker` |

Nothing in this table may change during the test (section 5).

### 1.2 What the test network offers

Read on 2026-12-05 from `public/get_instruments` on both hosts with no key
([evidence.json](forward-test-carry-testnet/evidence.json), `instruments`; made by
[evidence.py](forward-test-carry-testnet/evidence.py)):

| BTC-PERPETUAL | Test network (`test.deribit.com`) | Main market (`www.deribit.com`) | Frozen config |
|---|---|---|---|
| Type, settlement | `reversed` (inverse), BTC | `reversed`, BTC | inverse, BTC |
| Contract size, tick, minimum | 10 USD, 0.5 USD, 10 USD | 10 USD, 0.5 USD, 10 USD | same |
| Maker fee | 0.0% | 0.015% | 0.015% |
| Taker fee | **0.05001%** | 0.035% | 0.035% |
| Listed and active | yes | yes | |

Both hosts list the same 13 BTC futures (the perpetual and 12 dated contracts). Carry needs only the perpetual: its
spot leg is the BTC collateral the account already holds ([benchmark-carry.md](../benchmark-carry.md), "The idea on an
inverse contract"). So nothing the hedge needs is missing on the test network.

**Funding is not the same series.** Hourly funding of BTC-PERPETUAL from `public/get_funding_rate_history`, 2025-12-10
08:00 to 2026-12-05 06:00 UTC (evidence.json, `funding`):

| | Test network | Main market |
|---|---|---|
| Hours with a row | 8,550 | 8,638 |
| Mean, annualised | 4.65% | 2.11% |
| Share of hours at exactly 0 | 58.1% | 29.9% |
| Correlation of the hourly rates (8,550 common hours) | 0.054 | |
| Correlation of the rule's daily 7-day signal (338 days) | 0.133 | |
| Days the rule would be in the same state | 151 of 338 | |
| The rule run on that market's own funding: entries; daily decisions ending short | 3; 46 | 2; 172 |

The main market's figures agree with the go/no-go holdout year, which overlaps this window: two round trips
([verdict](../reports/2026-12-05-go-no-go-verdict.md), "Carry on the holdout year"). The test network's index price
tracks the main market's: on one snapshot (evidence.json, `ticker`) the two indexes differed by 0.10 USD on about
44,779 USD. That is one reading, not a study. Its funding comes from its own order book's premium over that index, and
that book is a test book.

### 1.3 Can carry run faithfully on the test network?

**Decisions and orders: yes. Profit and loss: no.**

- Faithful: the instrument, the contract, the collateral, the order type, the sizing, the decision time, the rule.
- Not faithful: the funding the account receives (a different series, above), the fee schedule (taker 0.05001%, maker
  0%) and the order book the market orders fill against.

If the runner read the test network's own funding, it would trade a different path from the strategy that passed
(same state on 151 of 338 days), and its income would be test-network funding. That would quietly change the strategy.
If it reads the main market's funding but is judged on the raw test-network account, its decisions are the strategy's
but its income is still test-network funding. Over the 172 days the main-market rule ended short, the test network's
funding was not the funding the strategy was built to earn.

### 1.4 The closest faithful version (proposed; the owner decides, O1)

1. **Signal from the main market.** The runner reads hourly funding from the main market's public endpoint
   `public/get_funding_rate_history`, the same source `scripts/data/fetch-deribit-history.js` uses for the funding
   file the rule was built and judged on. It holds no main-market key and may call no other method there.
2. **Orders on the test network.** Market orders on `test.deribit.com`, sized from the test-network account's own
   equity and price by the frozen functions. This tests the live runner, the exchange round trip, restarts and the
   ledger.
3. **The decision on a restated account (B, section 2).** After the test, a fixed command rebuilds the account on
   main-market data. It uses the live decisions and the live fill times. Prices are main-market 1-minute prices, funding
   is main-market hourly funding, and fees are the frozen fee rates. It is compared with the frozen backtest replayed
   over the same weeks (C).
4. **The raw test-network account (A)** is reported every day in BTC and USD, with its real fills and its own funding
   and fees. It decides the execution checks and the risk limits, not the return.

What this keeps blind: the rule, the config, the thresholds and the stopping rule are fixed here, before any of the
data they will be judged on exists.

What it cannot test: real main-market fills, queue position, rejections and outages, and main-market margin
behaviour. Those need real money, which is outside this stage.

Other choices the owner may make instead, each with its cost:

| | Option | What it would show | Cost |
|---|---|---|---|
| **1 (recommended)** | As above: main-market signal, test-network orders, judged on restated account B | the live runner implements the rule, and the rule's forward economics on the real market's data | the builds of section 9; no extra money |
| 2 | Main-market signal, judged on the raw test-network account A | the same execution checks; a return that is mostly test-network funding | the same builds without B; a pass or fail on return says little about carry |
| 3 | Test-network signal and account (everything on the test network) | that the code runs | trades a different path from the strategy that passed; tests a changed strategy |
| 4 | Forward replay on main-market data only, no orders | the forward economics | no execution test; T27's live-only checks are left open |

Under every option the pass bar of section 4 is applied to the series the option names. If the owner chooses 2, 3 or
4, this document is amended to match in a reviewed PR before the first order. No amendment is allowed after the first
order.

### 1.5 How the rule maps to live orders on the test network

| Step | Live action | Notes |
|---|---|---|
| Clock | Each day at 08:00:00 UTC by the exchange's clock (`public/get_time`). The runner refuses to decide when the host clock differs from it by more than 5 s | The engine's clock-jump halt (#168) does not cover this runner |
| Funding rows | From 08:00:00 UTC, read the main market's rows for the last 7 days. Wait up to 08:02:00 for the row stamped 08:00, then decide on the rows held, and record which rows were used. The decision is recorded by 08:03:00 | The backtest reads rows with `time_ms <= 08:00` |
| Equity and price | Read the test-network account's BTC equity (`private/get_account_summary`) and position (`private/get_position`), and the BTC-PERPETUAL 1-minute close of the 07:59 bar on the test network | Equity includes the open position marked at that close, as in the backtest |
| Decide | The frozen functions `signal`, `direction` (carry.js), `targetPosition`, `oneTimesEquity`, `rebalanceDecision` (tsmom.js), unchanged and imported, not copied | `CarryStrategy` itself refuses live connectors and stays as it is |
| Order | One market order (`buy_market` or `sell_market` through `src/deribit.js`, the live gate in force), label `carry-fwd\|rebalance`, for the difference in whole 10 USD contracts. Sent by 08:03:30; fill confirmed by 08:05:00 | No limit, stop, target or resting order exists in this rule |
| Confirm | Read the fills (`private/get_user_trades_by_instrument_and_time`) and the position. The position must equal the target | E2 |
| Fees and funding | Charged by the test network at its rates; recorded from `private/get_transaction_log` | Reported in A; B uses the frozen rates and main-market funding |
| Never | A long position; a second order in a day except to complete a partly filled one, or the stop and end closes of sections 3.1 to 3.4; any order to a host other than `test.deribit.com` | The runner refuses any other API host even if the live-gate variables are set |

The account must be flat on BTC-PERPETUAL with no open order before the first decision. It must be used by this runner
alone: a dedicated test-network subaccount that holds only BTC, at least **2 BTC** at point 0. Every figure is a
return, but size sets contract rounding: one 10 USD contract is at most 0.017% of 2 BTC at a price of 30,000 USD, and
less at higher prices, inside the 0.03% a fill that tau allows (section 4.2). B and C start at A's BTC equity at point
0, so all three round alike.

## 2. The judged series

Every series is a whole-account equity, in BTC and in USD, at every daily point (08:00 UTC) from the first decision to
the last point of section 3, flat days included. It counts every fill, every fee, every slippage and every hour of
funding.

| Series | What it is | Built from | Role |
|---|---|---|---|
| **A. Test-network account** | The account as the exchange reports it | the daily snapshot of `private/get_account_summary` (BTC equity) at 08:00, valued in USD at the test network's 1-minute close; fills, fees and funding from the ledger | Reported every day. Decides E1 to E4 and the risk limits |
| **B. Restated account (decides)** | The live runner's decisions on main-market economics | Starts at A's BTC equity at point 0. State changes (flat to short, short to flat) are filled at the main market's 1-minute open after the minute of the live fill, worsened by 2 ticks, the frozen slippage. The live fill's own slippage on the test network's book is reported in A and never enters B. B's resizes come from B's own equity through the frozen band, at 08:00, filled as the backtest fills. Fees at the frozen rates (taker 0.035%). Main-market hourly funding charged as the simulated broker charges it ([backtest-simbroker.md](../backtest-simbroker.md), "Account"). Valued in USD at the main market's 1-minute close | Decides F2 to F5 |
| **C. Expected (frozen backtest)** | What the frozen backtest says the same weeks should give | `scripts/backtest/run.js` with `g2-carry.run.json`, changed only in `family`, `purpose`, `from`, `to` (the window) and `startingEquityBTC` (A's BTC equity at point 0), on main-market data | The comparison for F1 to F3 |

Why B and not A decides is section 1.3. B follows the live state and the live fill times, so B minus C measures what
live execution changed: the minutes between 08:00 and the live fill, any decision that differed, and any missed day. A
resize is left to each account's own band. A's equity drifts from C's because the test network pays other funding.
That drift would make A's resizes differ from C's for a reason that has nothing to do with the strategy. A's resizes are
checked against A's own equity instead (E2).

**Reported beside them, deciding nothing:**

- the hedged-day series of [preregistration.md](preregistration.md), section 4C (USD return when short at both ends of
  the day, else 0), for B and for C;
- A, B and C split by state (days ending short, flat), funding and fees in BTC and USD, every fill with its time,
  price and slippage in ticks;
- A's funding against B's funding over the same hours, so the size of the test network's difference is on record.

## 3. Duration and stopping

### 3.1 Length, fixed now

- **Start, fixed by the calendar:** point 0 is the first 08:00 UTC decision at least 24 hours after the freeze PR
  (section 10) merges, and never before 2026-12-09 08:00 UTC, so that the signal's 8-day warm-up starts after the
  spent holdout (section 4.3). After the merge the operator sets it in the unit as `CARRY_FWD_POINT0` (an ISO UTC
  time, outside the config hash like the two values of section 5.1). The runner refuses to start without it, or unless
  it is exactly 08:00:00 UTC and not before 2026-12-09T08:00:00Z. It places no order and records no decision before
  it, and writes it as the first line of the attempt's ledger; on every restart it refuses to run if the value differs
  from that line. At point 0 it repeats the account check of section 6 (flat, no open order, BTC only, at least 2 BTC)
  and refuses to decide, as OF5, if any part fails. The runner must be running for point 0. If it is not, that day
  counts as missed (OF1), and point 0 does not move; a second miss stops the attempt (OF1). The freeze block records
  the main market's 7-day signal and the rule's state (flat or short) when the block is written, and the result
  reports the time from the freeze PR's opening to its merge, so any choice of start date is visible.
- **End:** the first daily point P at which both of these hold: P is at least 56 days after point 0, and a round trip
  is complete strictly before P (an entry fill, flat to short, and a later exit fill, short to flat, both by the live
  runner inside the window). If no such P comes first, the end is point 0 plus 182 days. At P the runner takes the
  snapshot and makes no decision. If it is short, it closes the position with one reduce-only market order, records
  it, and stops. That close is reported in A. In B and C the open position is closed notionally at P, at the main
  market's 08:00 open worsened by 2 ticks, at the taker fee, so F2 to F4 count its exit cost. Anything done to the
  account after that close is outside the test.
- **No early stop for success.** Nobody, the owner included, ends the test early because it looks good.

**Why these numbers.** Carry trades rarely. Out of sample it made 20 entries in 66 months, and in the holdout year 2
([results](../reports/2026-12-05-go-no-go-results.md), section 2;
[verdict](../reports/2026-12-05-go-no-go-verdict.md)). A fixed four weeks would often hold no fill at all, and then
neither execution nor costs are tested. A minimum number of round trips larger than 1 would usually need more than a
year. So the rule asks for one complete round trip, at least 8 weeks of whole-account days, and a cap.

The table runs the rule on the main market's public hourly funding, starting **flat** on every possible start day. A
flat start enters only when the 7-day signal rises above 5% (evidence.json, `window_length`). As a check, over the
out-of-sample decision days that replay makes 20 entries and 19 exits, the same counts as the committed backtest fills.

| A test starting flat on a given day | Out of sample (start days 2020-05-01 to 2025-05-03) | Holdout year (start days 2025-12-01 to 2026-06-05) |
|---|---|---|
| Start days | 1,829 | 187 |
| Median length (days) | 69 | 182 |
| 75th percentile (days) | 130 | 182 |
| Mean (days) | 94.6 | 140.2 |
| Reaches the 182-day cap with no completed round trip | 12.1% | 59.9% |
| Makes no entry at all by the cap | 2.7% | 0.0% |
| "Too few to tell" (section 7: no completed round trip and no entry at least 14 days before P) | 3.4% | 0.0% |
| C's whole-account drawdown above 30% in USD or in BTC (F5 would fail on BTC's path alone) | 34.4% | 0.0% |

Start days next to each other share most of their future, so these are not independent trials. The holdout-year
column describes one regime with about two round trips, not 187 separate tests. In that regime the test will most
likely run the full 26 weeks and end with a position open, which section 3.1 closes and charges. "Too few to tell"
(section 7) therefore does not mean "no completed round trip". It means no completed round trip **and** no entry at
least 14 days before P. A short held under about a week cannot pay for its round trip at the entry threshold (section
4.2), so an entry in the last days before P would fail F4 by construction; 14 days is twice that payback. Worked case:
no exit, and the only entry on day 175 of 182: too few to tell, not "Fails". The same, with the entry on day 100: judged
on every criterion. The drawdown row uses a daily approximation of C built from the main market's daily opens and
funding (evidence.py, `c_drawdowns`); on the holdout-year start days its 95th percentile in USD, 28.01%, equals the
holdout run's own maximum drawdown.

The end condition depends on the funding signal (when the rule exits), not on profit or loss. Nobody can steer it
without changing the rule.

### 3.2 Risk limits (an early stop, judged as a fail)

The runner checks these after every decision and every 5 minutes. A limit that trips stops the test: the runner
cancels any open order, closes the position with one reduce-only market order, writes one `ALERT` line and the
`stopped` record with its `cause` (section 3.4), and exits. If the close is refused it is tried once more after 60
seconds; if that is refused too, the runner writes an `ALERT` naming the open position, creates the kill-switch file and
exits, and the flatten step of section 3.4 applies. The verdict is "Stopped by a risk limit" (section 7).

| # | Limit | Trips when | Why |
|---|---|---|---|
| RL1 | Over-hedge | the short exceeds 1.10 x equity x mark price, on two checks in a row | The rule never shorts more than one equity's worth plus the 10% band. More is a short BTC bet |
| RL2 | Wrong side | any long position on BTC-PERPETUAL | The rule never goes long |
| RL3 | Margin | maintenance margin above 50% of equity | A 1x hedged short of an inverse contract keeps its margin ratio near the maintenance rate. A value this high means something else is open or the size is wrong |
| RL4 | Runaway orders | more than 2 orders on one day, or more traded in a day than the decision's amount plus 10 USD. The stop and end closes are exempt | One decision is one order. A loop is a bug |
| RL5 | Drawdown | A's whole-account drawdown above 35% in USD or in BTC | Five points beyond the F5 threshold, because A's funding differs from B's. Past this, F5 almost surely fails |
| RL6 | Kill switch | the kill-switch file exists, or the risk state file records a halt | The same switch as the engine ([risk-limits.md](../risk-limits.md), "The kill switch") |

### 3.3 Operational failures (an early stop, judged as incomplete)

| # | Failure | When |
|---|---|---|
| OF1 | Missed decisions | 2 daily decisions in total not recorded by 08:03 UTC (one is allowed and recorded; a missed day is never caught up later in the day) |
| OF2 | Ledger break | a fill, order or funding entry in the exchange's transaction log is missing from the ledger after one reconciliation; or the ledger's hash chain does not verify |
| OF3 | Reconcile failure | after a restart, the exchange's position differs from the ledger's last position by more than 10 USD |
| OF4 | Frozen state changed | the checkout's commit or the runner config's sha256, at start or at any daily check, differs from the forward frozen commit or the config hash in the freeze block |
| OF5 | Venue | the account check at point 0 fails (not flat, an open order, not BTC only, or under 2 BTC; sections 3.1 and 6), the test network unreachable for 48 hours, the account reset or its balance changed by anything other than fills, fees and funding, or the API key rejected |
| OF6 | Main-market data | the main market's funding endpoint unreachable at 3 daily decisions in a row (each is a skip under `minCoverage`, as the backtest does when data are missing) |

After an operational stop the cause may be fixed in a reviewed PR and the test started again as a new **attempt**,
from point 0, under a new freeze block that the operator files in a new freeze PR. A new attempt uses a new attempt id,
a new, empty state folder (so a new ledger with no `stopped` record) and a new kill-switch path, all in the new runner
config and its sha256. The old folder and kill-switch file stay untouched as the record of the stopped attempt. Without
this, the runner would find the old `stopped` record or kill-switch file and exit at start (section 6). Every attempt's
ledger and result are reported. At most two attempts; a third needs the owner's approval. A risk-limit stop is never
retried.

### 3.4 Who may stop it

- **The runner** stops itself on RL1 to RL6 and OF1 to OF6.
- **The owner** may stop it at any time, for any reason. The verdict is then "Incomplete: stopped by the owner".
- **An agent or operator** may stop it only when a limit above has tripped and the runner did not stop itself, or the
  watcher of section 6 reports the runner dead with a position open. They record the evidence (the ledger lines and
  the `ALERT` or journal lines) in the result.

**How to stop it**, in this order:

1. Create the kill-switch file: the absolute path in `TRADING_KILL_SWITCH_FILE`, set in the unit's environment and
   held in the runner config, so its value is covered by the config hash (the runner refuses to start if the two
   differ). Write the cause on its first line: `owner`, or `operator:RL<n>` or `operator:OF<n>` for the condition
   that held. A running runner sees it within 5 minutes, cancels any open order, closes the position with one
   reduce-only market order and exits.
2. If the runner does not report `stopped` within 10 minutes, or is not running: stop the unit
   (`systemctl --user stop carry-fwd-testnet.service`).
3. If the subaccount still holds a position: run the flatten command (section 9, item 9) with its required
   `--cause` argument (the same string as the file's first line). It sends one reduce-only market order to
   `test.deribit.com` only, for the whole position, and appends it to the ledger as `manual-flatten`, with the
   `stopped` record if the runner wrote none.
   The owner, or the operator under the condition above, may run it. RL4 and the "Never" row of section 1.5 exempt it.
4. Leave the kill-switch file in place. The attempt is over. A later attempt never reuses it (section 3.3).

Every stop writes a `stopped` record with a `cause`, so that each way of stopping maps to exactly one row of section 7:

| How it stopped | `cause` written | Section 7 row |
|---|---|---|
| The runner trips RL1 to RL5, or RL6 from a halt in the risk state file | `RL<n>` | Stopped by a risk limit |
| The runner trips OF1 to OF6 | `OF<n>` | Incomplete |
| Point P | `end` | judged on the criteria |
| Kill-switch file, first line `operator:RL<n>` or `operator:OF<n>` | that string | Stopped by a risk limit, or Incomplete |
| Kill-switch file, first line `owner`, empty or unreadable | the RL or OF condition the runner finds on its next check, if one holds (whoever made the file); otherwise `owner` | as that condition, or Incomplete |
| Flatten command with the runner dead | its `--cause` argument, checked against the same list; the evaluation command then re-reads the ledger and, if an RL or OF condition held at the last snapshot, records that condition instead of `owner` | as above |

The condition decides, not who acted: an owner stop while RL3 holds is recorded as `RL3`.

## 4. The pass bar

Fixed now. Every threshold below is computed by the evaluation command of section 4.3, never by hand.

### 4.1 Criteria

| # | Criterion | Threshold | On |
|---|---|---|---|
| F1 | **Decision parity.** (a) For every live decision, the frozen `signal` and `direction` on the funding rows the runner recorded give the state it recorded. (b) The live state equals C's state at every daily point | (a) no exception. (b) at most one point differs, and only a missed decision (OF1) or a point where the live rows and C's rows differ (each such point named, with both row sets) | A's decision records, C |
| F2 | **Return agreement.** The whole-account return over the window, in USD and in BTC | B within ±tau of C, where tau = 0.25 percentage points + 0.65 percentage points x (number of state-change fills in B) | B, C |
| F3 | **Drawdown agreement.** The whole-account maximum drawdown of the daily equity, in USD and in BTC | B's at most C's + tau | B, C |
| F4 | **Income net of every cost** (judged unless the result is "Too few to tell", section 7). Funding received minus fees minus slippage, over every fill and every hour held, in USD (each item at its own price) | at least 0 | B |
| F5 | **Whole-account drawdown.** Maximum drawdown of the daily equity | at most 30%, in USD and in BTC | B |
| E1 | Every daily decision recorded between 08:00:00 and 08:03:00 UTC | at most one missed | A |
| E2 | Every order's amount equals the frozen rule's \|target - position\| from A's recorded equity and price, to 10 USD; the position after each fill equals the target, to 10 USD; no order outside the rule | no exception | A |
| E3 | The ledger holds every trade and every funding and fee entry of the exchange's transaction log for the window; A's daily equity rebuilt from the ledger equals the exchange's snapshot within 0.01% | no exception | A |
| E4 | After every restart, the reconciliation found the ledger's position before any order | no exception | A |

The test passes only if every criterion holds and the result is not "Too few to tell" (section 7).

### 4.2 Why each threshold

- **F1.** The backtest and the runner call the same frozen functions on the same rows, so with the same inputs any
  difference is a bug. One missed day is allowed because a host can restart. A row-set difference is allowed because
  the endpoint, not the code, decides which rows exist at 08:00. Each one is named, so a reader can judge it.
- **tau in F2 and F3.** B and C differ by design only in when a state change fills. C fills at the 08:00 1-minute
  open. B fills at the main market's price at the live fill, which section 1.5 confirms by 08:05. On 365 days to
  2026-12-04, the absolute move of BTC-PERPETUAL on the main market from the 08:00 open to the 08:09 close had a 99th
  percentile of 0.614% (median 0.082%; evidence.json, `open_moves`); the window to 08:09 is wider than needed, so this
  errs loose. A state change moves one equity's worth, so each costs or gains at most about that much: 0.65 points per
  state-change fill. The fixed 0.25 points cover contract rounding (10 USD on an account of at least 2 BTC, section
  1.5: at most 0.017% a fill at 30,000 USD, below 0.03%), the resizes that B and C make from their own equity, and
  funding on the minutes between the two fill times. Both B and C charge 2 ticks of slippage. A test with one round
  trip has tau = 1.55 points. **Power:** C is the same rule replayed on the same main-market data, not a forecast made
  in advance, and tau is several times carry's whole income over the window (about 2.0% a year in the holdout year, so
  about 0.3% over 56 days). A pass on F2 and F3 therefore says the live runner's account matches the rule's; it says
  nothing about carry's economics.
- **Why the return criterion is income, not total return (F4).** The whole-account return is mostly the price of BTC:
  the account is long BTC in USD while flat, and short BTC in BTC terms while short. Out of sample, the whole account's
  USD return had an annualised volatility of 37.78%
  (`docs/reports/2026-12-05-go-no-go-results/outputs/runs/gng-g2-carry-a1/metrics.json`, `usd_view`). Over 56
  days that is about 14.8%, and over 182 days about 26.7%. Carry's income is small beside that. In the holdout year the
  account received 1,760.07 USD of funding on about 86,576 USD, about 2.0% a year
  ([verdict](../reports/2026-12-05-go-no-go-verdict.md)). One window of eight to twenty-six weeks cannot tell that
  income from BTC's move. So the whole-account return is held to the backtest (F2), and the income is held to its own
  floor (F4). F4 counts every fill's fees and slippage, including the entries and exits that the go/no-go judged series
  left out (39 of 42 fills out of sample). A floor of 0 matches the go/no-go holdout checks, which were point checks
  against 0 because "twelve months cannot prove an edge; they can only contradict one" (preregistration.md, section 5).
  At the entry threshold a position pays for its round trip in about a week: 5% a year for 7 days is 0.096% of notional,
  against 0.07% in fees plus about 0.004% in slippage ([benchmark-carry.md](../benchmark-carry.md), parameter table).
- **F5 at 30%.** In the holdout year the whole account's largest drawdown was 28.01% in USD and 26.87% in BTC
  ([verdict](../reports/2026-12-05-go-no-go-verdict.md)). Out of sample it was 59.67% in USD and 81.52% in BTC over 66
  months ([results](../reports/2026-12-05-go-no-go-results.md), section 2). A window of at most 26 weeks that loses more
  than the whole holdout year did, rounded up to 30%, contradicts the risk the go/no-go showed. This limit is set by
  BTC's price. A crash on flat days or a rally on short days fails it even when the rule worked. That is the risk an
  owner would carry live, so it decides. **False-fail rate:** replaying the rule from every start day (section 3.1),
  C's own whole-account drawdown passed 30% in USD or in BTC on 34.4% of out-of-sample windows (95th percentile 42.0% in
  USD, 68.0% in BTC) and on none of the holdout-year windows (evidence.json, `window_length`). When F5 is the only
  failed criterion and C's drawdown also passed 30%, section 7 reports a market-path fail, not a strategy fail.

### 4.3 Recomputing the expectation, after the test, by a fixed command

After point P, in a clean checkout of the forward frozen commit:

```bash
node scripts/data/fetch-deribit-history.js --instrument BTC-PERPETUAL --to <P plus 1 hour, ISO time>
node --max-old-space-size=12000 scripts/forward/carry-evaluate.js \
  --ledger <attempt ledger folder> --approval-id <the owner's forward-read id> --out forward/<attempt id>
```

`--to` is exclusive, so P plus 1 hour includes the funding row stamped P and every 1-minute bar before P. The
evaluation command cuts every series at P and reads nothing after it. The fetch
is not behind the holdout guard: it downloads public data and loads nothing into a backtest. The guard is a tripwire
on the repository's own loaders, not access control ([eval-holdout.md](../eval-holdout.md), "Limits"). The window's
main-market funding is also read every day by the runner, by design. What keeps the test blind is that every rule,
threshold and the approval id are fixed before that data exists; the guard records the one evaluation.

`scripts/forward/carry-evaluate.js` does not exist yet (section 9, item 6). Its contract is fixed here:

- It calls the holdout guard **once**, with a new purpose `forward` (section 9, item 5) and the owner's approval id,
  for the range from 8 days before point 0 to P. That covers the signal's warm-up and the window. The guard allows only
  ranges that start at or after 2026-12-01 08:00 UTC, the end of the spent holdout; point 0 is never before 2026-12-09
  08:00 UTC (section 3.1), so the range always qualifies.
- It runs C through `scripts/backtest/run.js` with the config of section 2, as a trial in the ledger (family
  `fwd-carry-testnet`).
- It builds B from the attempt's ledger and the same main-market data, and A from the ledger and snapshots. It closes
  B's and C's open positions notionally at P (section 3.1).
- It computes F1 to F5 and E1 to E4, the reported series of section 2, and the verdict row of section 7. It writes
  them to `forward/<attempt id>/result.json` and a `report.md`. It takes no threshold, seed or tolerance option.

A command that refuses or fails leaves the verdict "Incomplete" until it runs. A refusal before the guard call spends
nothing and may be retried. After the guard call the read is spent, and a second read needs a new approval id, which
the result states.

### 4.4 What a pass would and would not mean

A pass would mean:

- F1: the live runner made the frozen rule's decisions every day;
- F2 and F3: the account built from the live decisions and fill times, on main-market prices, funding and fees,
  matched the same rule replayed on the same data, within tau. This checks the runner, not carry (section 4.2,
  "Power");
- F4: on data that did not exist when this was written, carry's income covered every cost of every fill;
- F5: the account's drawdown stayed inside what the holdout year showed;
- E1 to E4: orders, fills, restarts and the ledger worked on a real exchange connection.

F1 and F4 are the evidence a pass adds: F1 that the live runner is the rule, F4 that the rule's income covered its
costs on unseen data. Nothing else in a pass speaks to carry's economics.

A pass would not mean:

- **That carry has an edge.** One window of 8 to 26 weeks, usually one or two round trips, cannot show a Sharpe ratio
  different from 0. In the holdout year a full year of whole-account USD returns gave a Sharpe ratio of 0.43 with a
  standard error of 1.00 (verdict). The go/no-go evidence for an edge is still the out-of-sample stage, which was not
  blind for carry, and the holdout year, which held two round trips. This test adds forward evidence of the same kind,
  not a significance test.
- **That main-market fills behave like test-network fills.** B uses main-market prices but not its order book. The
  test network's book, queue and outages are not the main market's.
- **That the margin path is safe in a crash**, unless one happened during the window.
- **That live trading should start.** A pass leads to a decision request to the owner, nothing else.

A fail means the forward evidence contradicts the backtest or the risk the owner saw, or the runner did not do what the
rule says. Either way, real-money trading is not proposed.

## 5. Blindness and integrity

### 5.1 Frozen before the first order

Once every item of section 9 has merged, the master commit at that moment is the **forward frozen commit**. The
runner runs that commit, and only that commit, from a dedicated clean checkout, for the whole attempt. The pre-start
checks of section 6 run on it. Then a short PR, branched from it, fills the freeze block (section 10) and changes
nothing else. That PR's merge starts the clock for point 0 (section 3.1). The runner never needs the block in its own
tree. It reads the two values OF4 compares against from the unit's environment: `CARRY_FWD_EXPECTED_COMMIT` (the
forward frozen commit) and `CARRY_FWD_CONFIG_SHA256` (the runner config's sha256). The operator copies both from the
block into the unit before the pre-start checks; both are known before the freeze PR opens. The runner checks them at
every start and at every daily check. The unit file itself is not hashed. The operator may set in it only
`CARRY_FWD_EXPECTED_COMMIT`, `CARRY_FWD_CONFIG_SHA256`, `CARRY_FWD_POINT0` (section 3.1),
`TRADING_KILL_SWITCH_FILE` and `DERIBIT_API_URL` (each must equal the config's value) and the `EnvironmentFile=` path of
the key. The one other permitted difference is the `--scratch-state <dir>` flag, used only on the rehearsal unit and in
`--preflight` runs (section 6); with it the runner never orders or decides. The block
names:

- the forward frozen commit and the code it holds: the runner, the watcher, the flatten command, the evaluation command
  and the guard purpose, each with the merge commit of its PR;
- the sha256 of `g2-carry.run.json`, `carry.js` and `tsmom.js`, which must equal section 1.1. Any difference
  invalidates the test;
- the sha256 of the runner's own config (the test-network host, the main-market host, the label, the state folder, the
  kill-switch path, the timings of section 1.5);
- the main market's 7-day signal and the rule's state when the block is written (section 3.1);
- the attempt id (point 0 itself is set by the merge time, section 3.1, and written as the first line of the attempt's
  ledger);
- the fee fields of BTC-PERPETUAL from `public/get_instruments` on both hosts when the block is written;
- a **reproduction check**. The backtest code has changed since the go/no-go freeze merge `05736f0` (the simulated
  broker, runner and historical connector among others), and C runs at the forward frozen commit. So, at that commit,
  `g2-carry.run.json` is run once on the research period. Its fills must equal the committed
  `docs/reports/2026-12-05-go-no-go-results/outputs/runs/gng-g2-carry-a1/fills.json` (42 entries), field for field. Its
  hedged-day series must equal the committed `judged-daily.json` in the same folder, point for point. Ledger sha256
  equal to `902ba0b6f26f002dacbd72bc1959b98e55df27e019b830f3a28e5c27658a0f82` is reported but not required, because a
  ledger format change alone would alter it. If the check fails, the test does not start. A change to carry's backtest
  path since `05736f0` would be a change to the strategy that passed. It is explained and resolved in a reviewed PR
  first. It is the first of the pre-start checks of section 6;
- the approval id of the one forward read (decision O2), so the read cannot be chosen after the test;
- the owner's choice under O1.

### 5.2 No change during the test

No parameter, threshold, timing, host, label, sizing or code change during an attempt, for any reason. A defect found
during the test is reported, and the attempt is stopped only if it is an operational failure of section 3.3. Then the
fix and a new attempt follow section 3.3. Nothing seen in A, B or C during the test may change this document. The
operators can see the account every day; that is why no criterion depends on when anyone looks, and why only the
limits of section 3 may stop it.

### 5.3 The ledger and the daily snapshot

- **Ledger.** Append-only JSON Lines files in the runner's state folder, outside the repository. Every line carries the
  sha256 of the previous line (the same chaining as `eval/holdout-access.jsonl`). One file each for:
  - decisions: time, the funding rows used (time and rate), coverage, signal, state, equity, price, position, target,
    action and reason, the same fields as the backtest's `decisions.json`;
  - orders: time sent, label, side, amount, order id, the test network's mark and best bid and ask at sending,
    exchange reply or refusal;
  - fills: from `private/get_user_trades_by_instrument_and_time`, with trade id, price, amount, fee and liquidity;
  - transactions: funding and fee entries from `private/get_transaction_log`;
  - snapshots and alerts.
- **Daily snapshot** at every 08:00 point, before the decision: equity, balance, margin and position, from
  `private/get_account_summary` and `private/get_position`. Only those numeric fields are stored. The account's name,
  e-mail, id and any key or token are never written.
- **Commit.** The result PR commits the ledger, the result and the report. It never commits an API key, the account's
  identity or the state folder's path.

### 5.4 Issue #72's testnet checklist

Most items on #72's checklist test the zone engine's bracket logic: stops, targets, resting entries and trail edits.
The carry runner has none of these. It places one market order a day and reads its position directly. So this test
neither needs nor closes those items. They stay on #72 for the zone engine's own testnet stage.

| Item | Status (2026-12-05) | For this test |
|---|---|---|
| #313 live order rejections, including asynchronous ones, in the run output | open | **Must land before the start.** The runner sends market orders through the same connector, and the ledger must hold every refusal |
| #331 subscribe alert consistency and recovery | open | **Must land before the start if the runner subscribes to any channel.** The design above polls and subscribes to nothing; if the build subscribes, #331 is required |
| #156 unknown order type rejected | closed | In force; the runner uses only `buy_market` and `sell_market` |
| #168 clock-jump halt | closed | Covers the engine, not this runner. Replaced here by the 5-second exchange-clock check of section 1.5 |
| #152, #169, #289 position cache and unknown size | closed | Not exercised: the runner reads `private/get_position` before each decision and after each fill and keeps no cache. An unknown position skips the day with an `ALERT` (it counts toward OF1) |
| #151, #252, #326 stop edits and their escalation and backoff | #326 open | Not exercised (carry places no stop). Accepted risk for this test; stays on #72 |
| #153, #277, #330 resting and orphaned entries, restart sweep | #330 open | Not exercised (no resting order). The runner's own restart check is E4 and OF3. Stays on #72 |
| #316 risk-state currency, #325 multi-position sizing | open | Not applicable: BTC only, one instrument |
| #317 failed-subscribe alert with debug off | closed | Not exercised unless the runner subscribes (see #331) |

## 6. Operations

- **Where.** The operator's always-on Linux host, as the systemd user unit `carry-fwd-testnet.service` running the
  forward frozen commit from a dedicated clean checkout, with lingering enabled so it survives logout (as in
  preregistration.md, section 9). The host name and paths are in the private runbook, not here.
- **Restart behaviour.** `Restart=on-failure`, `RestartSec=60`, at most 5 starts an hour, then the unit stays failed.
  At every start the runner checks, in this order: the commit and config hashes (OF4), `CARRY_FWD_POINT0`, the API
  host (`normalizeHost` of `src/engine/livegate.js` must equal the string `test.deribit.com` exactly, otherwise it
  refuses to start, before any key is read; the main-market host must equal `www.deribit.com` exactly and never
  receives the key), the exchange clock, the ledger's hash chain, and the exchange's
  position and open orders against the ledger (E4, OF3). Then it waits for the next 08:00 point. A start between 08:00
  and 08:03 with no decision for that day in the ledger makes it. A later start records the day as missed. After a
  host reboot the unit starts with no login session (lingering); the key reaches it then too (below). The runner exits
  with code 0 after any stop of its own (a risk limit, an operational failure, the end of the test) and when the
  kill-switch file or a `stopped` record exists at start, so `Restart=on-failure` never restarts a stopped test.
- **Alerting.** One `ALERT | carry-fwd | <what> | <next action>` line on standard error for each risk limit, operational
  failure, missed or skipped day, refused order, reconcile difference and restart. One `STATUS` line a day after the
  decision: state, A's equity in BTC, the action. Both go to the unit's journal. There is no paging. The operator reads
  the `ALERT` lines once a day.
- **Liveness watcher.** A separate timer, `carry-fwd-watch.timer` (section 9, item 8), that does not depend on the
  runner. It runs at 08:15 UTC and then every hour. It checks that the unit is active, that today's `STATUS` line
  exists after 08:15, and that the ledger's newest snapshot is under 25 hours old. If any check fails it writes one
  `ALERT` line to its own journal and posts it to the operator's existing alert channel, named in the private runbook,
  once per distinct failure per day. The operator receives it; nobody is paged. A unit that hit its restart limit, or
  died with a position open, is found within about an hour this way, not after two missed days. The watcher stands
  down once the ledger holds a `stopped` record and the ledger's last position is 0. It reads only the ledger and the
  unit's state, and holds no key. It shares the runner's host, so a lost
  host silences both; that limit is accepted for a test network, and the operator's daily read of the journal is the
  backstop.
- **The key.** A test-network API key issued on `test.deribit.com` for the dedicated subaccount, with account read and
  trade scope only and no wallet or withdrawal scope. The owner creates it and keeps it in the 1Password item
  "Deribit Testnet" (decision O3), the one source of the key.
  - **The unit** reads it through `EnvironmentFile=`: a file outside the repository, mode 0600, in the host's secrets
    folder named in the private runbook, holding only `DERIBIT_API_KEY` and `DERIBIT_API_SECRET`. The owner fills it
    from the 1Password item. This is how the host's unattended units read secrets, and it works after a reboot with no
    login session.
  - **Commands run by hand** read the key from the same two environment variables, `DERIBIT_API_KEY` and
    `DERIBIT_API_SECRET`, filled by the operator's secret helper so the key never appears in the shell, its history
    or a log. For the account under test (the flatten command of section 3.4, the runner's `--preflight` below):

    ```bash
    agent-secret run "Deribit Testnet" API_KEY DERIBIT_API_KEY -- \
      agent-secret run "Deribit Testnet" API_SECRET DERIBIT_API_SECRET -- <command>
    ```

  - **The smoke subaccount.** The pre-start smoke check runs on a second, separate test subaccount, funded with at
    least 0.01 BTC of test funds, with its own key (trade scope on that subaccount only). The 1Password item
    "Deribit Testnet" holds four fields: `API_KEY` and `API_SECRET` for the account under test, `SMOKE_API_KEY` and
    `SMOKE_API_SECRET` for the smoke subaccount. The smoke check uses the same two variables, filled from the smoke
    fields (`agent-secret run "Deribit Testnet" SMOKE_API_KEY DERIBIT_API_KEY -- agent-secret run "Deribit Testnet"
    SMOKE_API_SECRET DERIBIT_API_SECRET -- <command>`). That key never touches the account under test, and the
    runner never holds it.
  - The key is never written to the repository, the unit file, the ledger or a log. Rotating or revoking it is the
    owner's: the owner updates the item and the file together. A rejected key (OF5) or an unexpected account reset
    triggers a rotation review.
- **Who may stop it:** section 3.4.
- **Pre-start checks**, run on the forward frozen commit before the freeze PR opens, each recorded with its evidence
  in the freeze block:
  Most checks use the runner's read-only mode, `node scripts/forward/carry-testnet.js --preflight` (section 9, item
  2). It runs every start check of "Restart behaviour" above, then reads the account through `private/` read methods
  only, prints each result, and exits. It never sends an order, never records a decision, and writes nothing to the
  attempt's state folder. With `--scratch-state <empty folder>` it uses that folder, and a kill-switch path inside it,
  in place of the config's, for that run only. `--scratch-state` is the only permitted difference from the hashed
  config, and **with it the runner never sends an order and never records a decision, in any mode**, so a run with
  it cannot trade the account under test. Every `--preflight` run below is made with the account-under-test key
  (`API_KEY`, `API_SECRET`, through the helper above); a run refused by a start check stops before the key is read,
  and a run that passes them reads the account. The host comes from `DERIBIT_API_URL` alone, as `src/app.js` reads
  it today; the runner config records the expected host, and a difference between the two is itself a refusal. The
  reboot and watcher checks need a running unit, which the real attempt cannot have before `CARRY_FWD_POINT0` exists.
  They run on a **rehearsal unit**: a copy of `carry-fwd-testnet.service` whose `ExecStart` adds
  `--scratch-state <empty scratch folder>` (which also moves the kill-switch path into that folder), with a throwaway
  valid `CARRY_FWD_POINT0` on or after 2026-12-09 08:00 UTC. Because of `--scratch-state` it places no order and
  records no decision even past that time; it only starts, runs its start checks, reads the account and waits. It is
  stopped and removed after the two checks. The checks, in this order:
  - reproduction (section 5.1): `node scripts/forward/carry-evaluate.js --reproduce` (no key);
  - account: `--preflight` with the account-under-test key (`API_KEY`, `API_SECRET`, through the helper above)
    reports flat, no open order, BTC only, at least 2 BTC;
  - point 0: `--preflight --scratch-state <dir>` is refused with `CARRY_FWD_POINT0` unset, not exactly 08:00:00 UTC
    (08:30), before 2026-12-09T08:00:00Z (2026-12-08) or not an ISO time; with a valid value on or after 2026-12-09
    08:00 UTC it is accepted and writes that value as the first line of the scratch ledger; a second run with another
    valid value on the same scratch folder is refused;
  - host: `--preflight` with `DERIBIT_API_URL=www.deribit.com` is refused before any key is read;
  - frozen state: `--preflight` with a wrong `CARRY_FWD_EXPECTED_COMMIT`, then a wrong `CARRY_FWD_CONFIG_SHA256`, is
    refused each time;
  - kill switch: `--preflight --scratch-state <dir>` with the scratch kill-switch file present reports it and exits 0;
  - reboot (rehearsal unit): after the operator reboots the host with no login session, `systemctl --user status`
    of the rehearsal unit and its journal show the runner started, read the key from its `EnvironmentFile=`, and is
    waiting for its throwaway point 0;
  - watcher (rehearsal unit): the watcher reads the unit name and ledger folder from its own environment,
    `CARRY_FWD_WATCH_UNIT` and `CARRY_FWD_WATCH_LEDGER`, set in a drop-in of `carry-fwd-watch.service`. With them
    set to the rehearsal unit and its scratch folder, `systemctl --user stop` of the rehearsal unit makes the watcher
    post its `ALERT` to the alert channel within about an hour (the scratch ledger holds no `stopped` record, so the
    watcher does not stand down). Then the rehearsal unit and its scratch folder are removed, the drop-in is set back
    to `carry-fwd-testnet.service` and the attempt's ledger folder, and `carry-fwd-watch.timer` is disabled until the
    real unit starts, so it never alerts on the empty real ledger; `systemctl --user cat carry-fwd-watch.service`
    shows the restored values;
  - smoke: `node scripts/forward/carry-flatten.js --smoke --log <smoke log>` with the smoke key (above) places one 10
    USD market order, its reversal, and one flatten on the smoke subaccount. `--smoke` takes no `--cause` and refuses
    `--ledger`, so it cannot touch the attempt's ledger; the order ids and fills from the smoke log go into the freeze
    block. The account under test starts untouched;
  - state folder, the **last** check on the real attempt: `--preflight` without `--scratch-state` is refused if the
    attempt's state folder is not empty or its kill-switch path exists (this is what makes a new attempt start clean,
    section 3.3). No earlier check writes to that folder, so it is still empty at point 0. After the freeze PR merges,
    the operator sets `CARRY_FWD_POINT0`, starts the real unit, and enables `carry-fwd-watch.timer`. At point 0 the
    runner itself repeats the account check (flat, no open order, BTC only, at least 2 BTC) before its first decision,
    and stops as OF5 if any part fails, because the account may have changed since this check;
  - for an attempt after the first, every check above is repeated.

## 7. The verdict table

Taken in this order; the first row that applies is the result.

| Result | When |
|---|---|
| **Stopped by a risk limit** | The `stopped` cause is `RL1` to `RL5`, `RL6` from a halt in the risk state file, or `operator:RL<n>` |
| **Incomplete** | The cause is `OF1` to `OF6`, `operator:OF<n>` or `owner` (the owner's kill switch with no RL or OF condition holding), or the evaluation command could not compute the criteria |
| **Fails execution** | Any of E1 to E4 fails |
| **Too few to tell** | No completed round trip, no entry fill at least 14 days before P (section 3.1), and F1 holds. An F1 failure is never hidden here: it falls to "Fails" |
| **Fails on market path** | F5 is the only failed criterion, and C's own drawdown also passed 30% in the same currency |
| **Fails** | Any of F1 to F5 fails |
| **Passes** | Every criterion holds |

The first two rows read the `stopped` record's `cause` (section 3.4), so each way of stopping maps to one row.

The sentences, with `<...>` filled from the result:

| Result | Sentence |
|---|---|
| Passes | "The funding-carry strategy passed its forward test on Deribit's test network. Over `<n>` days from `<start>` to `<end>` the live runner made every decision of the frozen rule. The account restated on main-market prices, funding and fees returned `<b_usd>`% in USD and `<b_btc>`% in BTC, against `<c_usd>`% and `<c_btc>`% for the backtest over the same days. Its income net of every cost was `<f4>` USD. Its largest drawdown was `<dd_usd>`% in USD and `<dd_btc>`% in BTC. This shows the live runner implemented the rule and, on unseen data, the rule's income covered its costs. One window of `<k>` entries cannot show an edge, and the agreement with the backtest checks the runner, not carry's economics. It is a reason for the owner to decide on live trading, not a decision to trade live." |
| Fails on market path | "The funding-carry strategy's forward test on Deribit's test network failed its drawdown limit on BTC's price path: the account fell `<dd>`% in `<currency>`, and the frozen rule replayed on the same data fell `<c_dd>`%. The runner and the rule behaved as specified. Live trading is not proposed." |
| Fails | "The funding-carry strategy failed its forward test on Deribit's test network (`<failed criteria with values>`). Live trading is not proposed." |
| Fails execution | "The live carry runner failed its execution checks on Deribit's test network (`<failed checks>`). The strategy was not tested; live trading is not proposed." |
| Too few to tell | "The funding-carry strategy's forward test on Deribit's test network had too few trades to tell: no completed round trip and no entry at least 14 days before the end (`<k>` entries in `<n>` days). Live trading is not proposed." |
| Stopped by a risk limit | "The funding-carry strategy's forward test on Deribit's test network was stopped by a risk limit (`<limit>`, `<value>`, `<time>`). Live trading is not proposed." |
| Incomplete | "The funding-carry strategy's forward test on Deribit's test network did not finish (`<reason>`): no verdict." |

Every row prints A, B, C and the hedged-day series below the sentence. Those figures cannot change the sentence.

**After the verdict.** A pass creates one decision request for the owner: whether, when and at what size to trade
live. It never turns live trading on. The live gate (`src/engine/livegate.js`) still needs both of its settings for any
host other than the test network, and nothing in this repository sets them. A fail, a "too few" or an "incomplete" is
reported in the same words and with the same prominence. Testing carry again needs a new pre-registration.

## 8. Decisions for the owner before the first order

| # | Decision | Recommended | Why |
|---|---|---|---|
| O1 | Which version runs (section 1.4) | Option 1: main-market signal, test-network orders, judged on the restated account B | The test network's funding is not the main market's (hourly correlation 0.05); judging A would measure it |
| O2 | One approval id for the single post-test read of main-market data over the window (section 4.3), and the guard purpose `forward` that reads only at or after 2026-12-01 08:00 UTC | Issue it now, recorded in the freeze block | Fixing it before the test means the read cannot be chosen after the results are seen |
| O3 | A dedicated test-network subaccount holding at least 2 BTC, and its API key (account read and trade only, no wallet or withdrawal scope); a second smoke subaccount with its own key; the smoke subaccount funded with at least 0.01 BTC of test funds; both keys in the 1Password item "Deribit Testnet" as fields `API_KEY`, `API_SECRET`, `SMOKE_API_KEY` and `SMOKE_API_SECRET`; and the unit's `EnvironmentFile=` filled from the first two | Create them before the pre-start checks | Keys are the owner's to create; the subaccount keeps this test apart from any zone-engine testnet run |

## 9. What must be built before the start

Each item is its own reviewed PR. Sizes: S under a day, M one to two days, L three days or more.

| # | Item | Size | Depends on |
|---|---|---|---|
| 1 | Main-market public funding reader: `public/get_funding_rate_history` only, no credentials, a test that it cannot send any `private/` method | S | |
| 2 | Live carry runner (`scripts/forward/carry-testnet.js`): the clock, timing and decision of section 1.5, calling the frozen functions; `CARRY_FWD_POINT0`, `CARRY_FWD_EXPECTED_COMMIT` and `CARRY_FWD_CONFIG_SHA256`; the read-only `--preflight` mode; the `--scratch-state <dir>` flag in both preflight and unit mode, which replaces the state folder and kill-switch path and blocks every order and decision (section 6); the account check at point 0; one market order through `src/deribit.js`; fill confirmation; refuses any host but exactly `test.deribit.com` before reading the key, with tests on lookalike hosts. With a parity test: on recorded inputs its decisions equal `CarryStrategy`'s | L | 1, #313 |
| 3 | Ledger and snapshots (section 5.3): hash-chained JSON Lines, transaction-log reconciliation, an allowlist of stored fields per ledger file with a test that fails on any other key (so no account identity reaches the public result) | M | 2 |
| 4 | Risk limits RL1 to RL6, the stop procedure, operational checks OF1 to OF6, `ALERT` and `STATUS` lines | M | 2, 3 |
| 5 | Holdout guard purpose `forward`: one call per approval id, ranges only at or after 2026-12-01 08:00 UTC, logged in `eval/holdout-access.jsonl` | S | |
| 6 | Evaluation command `scripts/forward/carry-evaluate.js` (section 4.3): C through `run.js`, B from the ledger, A, F1 to F5, E1 to E4, the verdict row; and its `--reproduce` mode for the reproduction check of section 5.1 (runs `g2-carry.run.json` on the research period and compares fills and the hedged-day series with the committed G2 outputs) | L | 3, 5 |
| 7 | The unit and runbook: a public template of `carry-fwd-testnet.service` with systemd sandboxing (`NoNewPrivileges`, `ProtectSystem`, `PrivateTmp`, writes only to the state folder) and a lockfile install (`npm ci`); the private runbook names the host, paths, the alert channel, the secret helper call, and the install, start, stop and removal commands | S | 2 |
| 8 | Liveness watcher `carry-fwd-watch.timer` and its script (section 6), reading `CARRY_FWD_WATCH_UNIT` and `CARRY_FWD_WATCH_LEDGER` from a drop-in; holds no key | S | 3, 7 |
| 9 | Flatten command `scripts/forward/carry-flatten.js` (section 3.4): one reduce-only market order on `test.deribit.com` only, a required `--cause`, appended to the ledger; and its `--smoke` mode for the pre-start check (one order, its reversal and a flatten on the smoke subaccount; no `--cause`; refuses `--ledger`; writes only `--log`) | S | 2, 3 |
| 10 | #313 (open) | M | |

Then the pre-start checks of section 6 on the forward frozen commit, the freeze PR (section 10), and point 0.

## 10. Freeze

Filled by the forward freeze PR, before the first order. That PR changes nothing but the lines between the markers.

<!-- forward-freeze:start -->
**FORWARD FREEZE BLOCK: not yet filled.**

- Owner's choice under O1:
- Forward frozen commit:
- Merge commits of section 9 items 1 to 10:
- sha256 of `g2-carry.run.json`, `src/strategies/carry.js`, `src/strategies/tsmom.js` (must equal section 1.1):
- sha256 of the runner config, and of `package-lock.json` at the forward frozen commit:
- Starting BTC equity of the subaccount (at least 2 BTC):
- Main-market 7-day signal and the rule's state when this block is written; the fee fields on both hosts:
- Reproduction check of section 5.1 (fills and hedged-day series equal the committed G2 outputs; ledger sha256
  reported):
- Forward-read approval id (O2):
- Pre-start checks of section 6, with their evidence:
- Attempt id. Point 0 is not filled here: it is the first 08:00 UTC at least 24 hours after this PR merges and not
  before 2026-12-09 08:00 UTC; the operator sets it as `CARRY_FWD_POINT0`, and the runner writes it as the first line
  of the attempt's ledger. A later attempt's freeze PR replaces these lines; the earlier block stays in git history and
  its result:
<!-- forward-freeze:end -->

## Sources

- [evidence.py](forward-test-carry-testnet/evidence.py) and its output
  [evidence.json](forward-test-carry-testnet/evidence.json) (read 2026-12-05 06:49 UTC). They hold the instrument and
  fee table, a price snapshot, the funding comparison, the 08:00 price moves, and the window-length study with its
  "too few to tell" and drawdown rates. Run from the
  repository root:

  ```bash
  python3 -I docs/go-no-go/forward-test-carry-testnet/evidence.py \
    > docs/go-no-go/forward-test-carry-testnet/evidence.json
  ```

  It reads only Deribit's public API and the committed out-of-sample fills. A rerun changes `read_at_utc`,
  `instruments` and `ticker`, which are read at run time; the funding, price and window-length sections read fixed
  windows.
- The go/no-go record: [preregistration.md](preregistration.md),
  [results](../reports/2026-12-05-go-no-go-results.md) (PR #333) and
  [verdict](../reports/2026-12-05-go-no-go-verdict.md) (PR #334), with the committed outputs under
  `docs/reports/2026-12-05-go-no-go-results/`.
- The rule: [benchmark-carry.md](../benchmark-carry.md), `src/strategies/carry.js`, `src/strategies/tsmom.js`.
- Live paths: `src/deribit.js`, `src/engine/livegate.js`, [risk-limits.md](../risk-limits.md).
