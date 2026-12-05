# Risk-based bar gng-g1-zones-legacy-reference-risk-a1

Writer `gng-g1-zones-legacy-reference-risk`. Target: walkforward `walkforward/gng-g1-zones-legacy-reference-a1`, strategy zones. Definitions: docs/go-no-go/preregistration.md, sections 4C and 4D; docs/eval-risk.md. Reads existing runs only: nothing is replayed and no trial is written.

Judged series: the out-of-sample daily returns in BTC: 2010 daily returns, 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z.

## C1 to C4: NOT all pass

| # | Value | Threshold | Result | Reason |
|---|---|---|---|---|
| C1 | -0.8182 | above 0 | FAIL |  |
| C2 | 0.0030 | max drawdown at most 20% and no halt | pass |  |
| C3 | 2.4549 | L above 0 and no L_y above 0.5 L | FAIL | year 2020 holds more than half of L |
| C4 | -1.4153 | at or above 0 | FAIL |  |

C1 in BTC for ranking (section 4): -0.8182.

## D: does not apply

section 4D applies to the tsmom candidates and the slow-trend gate only

**Does not pass.**

