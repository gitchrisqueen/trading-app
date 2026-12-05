# Risk-based bar gng-g2-tsmom-long-only-risk-a1

Writer `gng-g2-tsmom-long-only-risk`. Target: run `runs/gng-g2-tsmom-long-only-a1`, strategy tsmom. Definitions: docs/go-no-go/preregistration.md, sections 4C and 4D; docs/eval-risk.md. Reads existing runs only: nothing is replayed and no trial is written.

Judged series: the out-of-sample daily returns in BTC: 2010 daily returns, 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z.

## C1 to C4: NOT all pass

| # | Value | Threshold | Result | Reason |
|---|---|---|---|---|
| C1 | 0.1531 | above 0 | pass |  |
| C2 | 0.1851 | max drawdown at most 20% and no halt | pass |  |
| C3 | 0.5086 | L above 0 and no L_y above 0.5 L | FAIL | year 2020 holds more than half of L |
| C4 | 0.1345 | at or above 0 | pass |  |

C1 in BTC for ranking (section 4): 0.1531.

## D: applies

a tsmom candidate (section 4D)

| # | Value | Threshold | Result | Reason |
|---|---|---|---|---|
| D1 | -0.0322 | above 0 | FAIL |  |

### perpetual_long, in BTC

| Daily returns | Total return | Sharpe (SE) | Max drawdown |
|---|---|---|---|
| 2010 | 0.8191 | 0.827 (0.430) | 0.2341 |

**Does not pass.**

