# Go/no-go verdict for G1 and G2 (T26)

Issue #71. This is the last step of the pre-registered test
([preregistration.md](../go-no-go/preregistration.md)): the one holdout read of section 5, and the section 6 sentences
for both goals. The out-of-sample figures, the finalists and the G1 verdict are in the results report
([2026-12-05-go-no-go-results.md](2026-12-05-go-no-go-results.md), PR #333). That report merged before the holdout was
read (merge `5a77512`, 2026-12-05 05:34:16 UTC), as section 5 item 1 requires. Backtest only: no order was placed and
nothing talked to an exchange.

## The verdict

| Goal | Finalist | OOS result | Holdout result | Section 6 sentence |
|---|---|---|---|---|
| G1 | none: G1 had no parameter set (all 22 folds flat) | Too few | Not run | "The documented strategy is not shown to be profitable: too few trades to tell (0 out-of-sample trades in 0 weeks; the smallest edge this sample can detect is not defined, because there are no trades)." |
| G2 | the funding-carry benchmark, `g2-carry.run.json` | Passes | **Consistent** | "The G2 finalist, `carry`, passes the bar: out of sample and on the holdout year. This is a reason to start the test-network stage, not to trade real money." |

**G1, in plain words:** at none of the 18 readings of the documented supply-and-demand strategy did a 12-month training
window, after fees, slippage and funding, earn a training profit score above 0. So the walk-forward never let it trade
out of sample. By this bar the documented strategy is not shown to be profitable.

**G2, in plain words:** one strategy on the same code base passes the same bar: the funding-carry benchmark, judged on
its hedged days. It is a benchmark, not a zone strategy. It earns funding by holding a short perpetual against its BTC
collateral, and it is flat when funding is not attractive. Read the pass with the limits below. It is a reason to start
the test-network stage. It is not a reason to trade real money, and choosing it changes the strategy family, which is
the owner's decision.

Sentences added under section 6:

- "The tsmom long-only benchmark beat every zone strategy tested on the shared risk-based measure (Sharpe ratio lower
  bound 0.1531 against n/a). Trading it instead of a zone strategy changes the strategy family, which is the owner's
  decision." No zone strategy had a defined C1, so "n/a" is read as not above it, and tsmom long-only itself failed
  the bar (C3, D1, B1). Both are in the results report, section 5.
- "The tsmom results over the research period were known before this test; the holdout year was their only unseen
  test." The same holds for carry (section 2, "Already seen").
- The axes left out of the G1 grid: the table in the results report, section 5.
- "No G2 candidate passes the bar; the documented strategy is the one strategy found that passes." Not added: G1 did
  not pass. "No strategy tested passes the bar: none was found." Not added: the G2 finalist passed.

## The holdout read

| Item | Value | Source |
|---|---|---|
| Command | `timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/eval/gonogo.js --g1 none --g2 backtests/go-no-go/g2-carry.run.json --approval-id ruling-269-2026-12-03 --id gng-holdout-a1 --writer gng-holdout --out runs > gng-logs/holdout-a1.log 2>&1`, as the results report fixed it | `gng-logs/holdout-a1.log` |
| Commit | `05736f0ccb9946e13ae0c839450672950d9c3ef6` (the freeze merge), in the run checkout. The run's own `report.md` says "Code commit: unknown"; the result file and the log header carry the commit | the log's header; `holdout/gng-holdout-a1-result.json` (`commit`) |
| Guard call | one, purpose `gonogo`, at 2026-12-05 05:36:20 UTC, for 2025-11-24 08:00 to 2026-12-01 08:00 UTC (warm-up included); `readCount` 1, `prev` all zeros | the new line of `eval/holdout-access.jsonl`; `gng-logs/holdout-state-after.txt` (`go/no-go reads: 1`) |
| Window | 2025-12-01 08:00 to 2026-12-01 08:00 UTC (365 daily returns) | the log; `holdout/gng-holdout-a1-g2/report.md` |
| Result status | `complete` (the log ends "Wrote runs/gng-holdout-a1-result.json"); the wrapper recorded exit code 0 at 05:36:27 UTC | `holdout/gng-holdout-a1-result.json` (`status`); `gng-logs/holdout-a1.log`; `gng-logs/holdout-operator-record.txt` |

| Check | Value | Threshold | Result |
|---|---|---|---|
| H1, H4 | n/a | R strategies only | not applicable (carry has no R) |
| H2 | judged-series Sharpe 4.5910 (standard error 1.1751) | above 0 | holds |
| H3 | maximum drawdown of the judged daily equity 0.35% | at most 20% | holds |
| H5 | 0 halts | no halt | holds |
| H6 | n/a | strategies under D only | not applicable |

Source: `holdout/gng-holdout-a1-result.json`, `finalists.g2.classification`. Section 5 item 3 says these checks are point
estimates: "Twelve months cannot prove an edge; they can only contradict one." They did not contradict this one.

### Before the read: the data fetch, and one refusal that spent nothing

- After PR #333 merged, the holdout bars and funding were fetched with
  `node scripts/data/fetch-deribit-history.js --instrument BTC-PERPETUAL --to 2026-12-01T08:00:00Z`. It exited 0. It
  wrote 2025-12 to 2026-12 (the last one partial, 480 rows), with 0 gaps in each new month, and 8,768 new funding rows.
  It skipped every older month, and `first_bar_ms` is unchanged (`gng-logs/holdout-fetch-a1.log`). The BTC manifest
  sha256 is now `ce4909bf8ed1067a24b8965dd7bc20406ce5c72129cbc115b35f1207df0f4f29`, and funding is
  `f63846797f6c7c62fd4fac5f30ee719e635f41dc7403c2f3e4510a8b9d840c10` (`gng-logs/holdout-state-after.txt`). The holdout
  bars and funding are not committed (`data/` is git-ignored), so the read cannot be replayed from the repository. The freeze-block
  hashes describe the research data only.
- The first start of the read was refused with `TREE_DIRTY` (`gng-logs/holdout-a1.refused-TREE_DIRTY.log`). The
  command prints no exit code or time, so the wrapper recorded them: exit code 1 at 05:35:57 UTC
  (`gng-logs/holdout-operator-record.txt`, which also holds the shell outputs quoted below). The cause: the gonogo command counts an untracked file under
  `eval/trials/` as dirty, while the run commands allow one. The run checkout held the 14 `gng-` ledgers untracked,
  because they were committed only to master in PR #333. Under eval-gonogo.md, a refusal comes before the guard call and
  spends nothing. `npm run eval:holdout` still showed `go/no-go reads: 0`, and the access log has one line only, with
  `prev` all zeros. The 14 ledgers were byte-identical to the copies committed in PR #333 (`cmp`). They were moved out
  of the checkout, which left `git status --porcelain` empty. Those three are operator observations, copied into the
  operator record; no command writes them to a file.
  The same command then ran at 05:36:20 UTC. The ledgers were moved back afterwards. The holdout writes no trial, so
  they play no part in the read. The read happened once. No second guard call was made, and none can be: the approval
  id is now in the access log.

### Carry on the holdout year: the size behind the Sharpe ratio

The carry account made 4 fills, two round trips: short from 2025-12-29 to 2026-02-06, and short again from 2026-07-11
to 2026-11-21. It was flat on every other day (`holdout/gng-holdout-a1-g2/fills.json`). 170 of the 365 daily returns
started and ended short, and the other 195 are 0 in the judged series
(`holdout/holdout-hedged-days.json`, made by `holdout/holdout_hedged_days.py` from `fills.json`).

H2's Sharpe ratio of 4.59 is large because the judged series is calm, not because it earned much:

- **What the hedged days earned:** the days that ended short compounded **+1.43% in USD** over 172 days. This is the
  run report's nearest committed figure (`holdout/gng-holdout-a1-g2/report.md`, "Days ending short"). It counts days
  by where they end, so it is not exactly the 170-day judged series. Funding received over the year was 1,760.07 USD
  on an account of about 86,576 to 94,230 USD, and fees were 124.98 USD (0.19% of the starting equity).
- **H2 is a point estimate.** Its standard error is 1.1751, so H2 minus 1.96 standard errors is about 2.29.
- **The whole account, in USD:** +8.84% over the year, Sharpe 0.43 (standard error 1.00), maximum drawdown 28.01%
  (same report, "Risk-based metrics in USD"). That cannot be told from zero. Most of it came on the flat days (+7.31%
  over 193 days ending flat), when the BTC collateral is long BTC in USD terms.
- **The whole account, in BTC:** +55.39% (Sharpe 1.63, standard error 0.97, maximum drawdown 26.87%). This is mostly
  the short position's gain while BTC fell: the fills were at $89,537.5 and $64,725, then at $64,149.5 and $57,886.
  It is not carry.

Direction: read alone, the judged series and its H2 flatter carry. Section 4C fixes the judged series, so none of this
changes the verdict. It sets the size of what passed. Out of
sample, too, the judged series was small in return: its total log return was 0.5409 over 66 months (about +71.8%),
from `outputs/runs/gng-g2-carry-a1/risk/gng-g2-carry-risk-a1.json`, criterion C3 inputs.

## What this does and does not show

- **The OOS stage was not blind for carry.** Its research-period results were known before the pre-registration. Its
  judged series was defined after they were known (section 2, "Already seen"). The holdout year was its one unseen
  test.
- **The judged series leaves out the days it enters and leaves the short.** Out of sample, 39 of 42 fills and their
  fees fell on zeroed days. That is 1.358% of equity in fees and an estimated 0.138% in slippage. Charging them lowers
  the judged Sharpe from 4.825 to 4.674 (results report, section 2). On the holdout year, all 4 fills fell on days that
  did not start and end short, so their fees are outside H2 and H3 too: 0.00186 BTC in total, 0.19% of the starting
  equity (`holdout/holdout-hedged-days.json`; `holdout/gng-holdout-a1-g2/report.md`). Direction: this flatters carry.
- **The holdout year rests on two round trips.** The H2 standard error is 1.18 on a Sharpe of 4.59. It is a point
  estimate on 170 hedged days (`holdout/holdout-hedged-days.json`), not a precise one, and those days earned about
  1.4% in USD (above).
- **What carry is.** It is a funding harvest on a hedged short, with no BTC exposure on the judged days. Out of sample,
  its full BTC series lost 74.12%: while short, the account's BTC balance falls as BTC rises, and BTC rose over the
  span (its first fill was at $10,124 and its last at $108,772, `outputs/runs/gng-g2-carry-a1/fills.json`). The bar judges only the hedged days, in USD, as section 4C fixes.
- **The simulated broker's biases still apply** (results report, section 10): no live fills, trade-price stops, no
  queue, partial fill, margin or liquidation model, and the plan's assumed fee rates.
- **Passing is a reason to go to the test network (T27), not to trade real money.** Real-money trading is the owner's
  decision and needs at least four weeks on the test network first (section 7).

The holdout is spent. Under section 5 item 5 it is not read again under this or any other approval id. Testing again
needs data after 2026-12-01, a new boundary set by the owner, and a new pre-registration.

## Files in this PR

- `eval/holdout-access.jsonl`: the one new line the guard wrote (section 5 item 2).
- `gng-logs/holdout-a1.log` (the read), `gng-logs/holdout-a1.refused-TREE_DIRTY.log` (the refused start),
  `gng-logs/holdout-fetch-a1.log` (the data fetch) and `gng-logs/holdout-state-after.txt` (data hashes, access-log status
  and tree state after the read).
- `gng-logs/holdout-operator-record.txt`: the wrapper's start times and exit codes, and the shell outputs observed
  before, between and after the two starts.
- `docs/reports/2026-12-05-go-no-go-results/holdout/`: the result file, `holdout_hedged_days.py` and its output
  `holdout-hedged-days.json`, and the G2 run's report, metrics, manifest, requests, decisions, trade log and fills. Its 45 MB `ledger.json` stays in the run checkout. `fills.json` holds its 4
  entries of type `fill`, unchanged.
