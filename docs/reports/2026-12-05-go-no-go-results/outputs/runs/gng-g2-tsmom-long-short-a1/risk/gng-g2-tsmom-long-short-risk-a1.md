# Risk-based bar gng-g2-tsmom-long-short-risk-a1

Writer `gng-g2-tsmom-long-short-risk`. Target: run `runs/gng-g2-tsmom-long-short-a1`, strategy tsmom. Definitions: docs/go-no-go/preregistration.md, sections 4C and 4D; docs/eval-risk.md. Reads existing runs only: nothing is replayed and no trial is written.

Judged series: the out-of-sample daily returns in BTC: 2010 daily returns, 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z.

## C1 to C4: all pass

| # | Value | Threshold | Result | Reason |
|---|---|---|---|---|
| C1 | 0.1336 | above 0 | pass |  |
| C2 | 0.1985 | max drawdown at most 20% and no halt | pass |  |
| C3 | 0.4123 | L above 0 and no L_y above 0.5 L | pass |  |
| C4 | 0.1067 | at or above 0 | pass |  |

C1 in BTC for ranking (section 4): 0.1336.

## D: applies

a tsmom candidate (section 4D)

| # | Value | Threshold | Result | Reason |
|---|---|---|---|---|
| D1 | -0.0496 | above 0 | FAIL |  |

### perpetual_long, in BTC

| Daily returns | Total return | Sharpe (SE) | Max drawdown |
|---|---|---|---|
| 2010 | 0.8191 | 0.827 (0.430) | 0.2341 |

**Does not pass.**

