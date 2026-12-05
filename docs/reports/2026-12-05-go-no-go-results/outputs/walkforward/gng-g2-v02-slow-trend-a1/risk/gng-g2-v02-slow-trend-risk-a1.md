# Risk-based bar gng-g2-v02-slow-trend-risk-a1

Writer `gng-g2-v02-slow-trend-risk`. Target: walkforward `walkforward/gng-g2-v02-slow-trend-a1`, strategy zones. Definitions: docs/go-no-go/preregistration.md, sections 4C and 4D; docs/eval-risk.md. Reads existing runs only: nothing is replayed and no trial is written.

Judged series: the out-of-sample daily returns in BTC: 2010 daily returns, 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z.

## C1 to C4: NOT all pass

| # | Value | Threshold | Result | Reason |
|---|---|---|---|---|
| C1 | n/a | above 0 | FAIL | not defined: daily returns have no variance |
| C2 | 0.0000 | max drawdown at most 20% and no halt | pass |  |
| C3 | 0.0000 | L above 0 and no L_y above 0.5 L | FAIL | L = 0 is not above 0 |
| C4 | n/a | at or above 0 | FAIL | not computable: the doubled-cost file walkforward/gng-g2-v02-slow-trend-a1/costs2x/gng-g2-v02-slow-trend-costs2x-a1 does not exist |

C1 in BTC for ranking (section 4): n/a (not defined: daily returns have no variance).

## D: applies

the slow-trend gate, issue #97 (section 4D)

| # | Value | Threshold | Result | Reason |
|---|---|---|---|---|
| D1 | n/a | above 0 | FAIL | not computable: no test run: every fold was flat |

### perpetual_long, in BTC: not available

**Does not pass.**

