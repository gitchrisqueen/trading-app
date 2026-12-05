# Risk-based bar gng-g2-carry-risk-a1

Writer `gng-g2-carry-risk`. Target: run `runs/gng-g2-carry-a1`, strategy carry. Definitions: docs/go-no-go/preregistration.md, sections 4C and 4D; docs/eval-risk.md. Reads existing runs only: nothing is replayed and no trial is written.

Judged series: the carry benchmark's hedged days in USD (section 4C), 0 on every other day: 2010 daily returns, 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z.

## C1 to C4: all pass

| # | Value | Threshold | Result | Reason |
|---|---|---|---|---|
| C1 | 4.0933 | above 0 | pass |  |
| C2 | 0.0130 | max drawdown at most 20% and no halt | pass |  |
| C3 | 0.3707 | L above 0 and no L_y above 0.5 L | pass |  |
| C4 | 4.1083 | at or above 0 | pass |  |

C1 in BTC for ranking (section 4): -1.1792.

## Beside it, deciding nothing

The judged series decides C1 to C4. The full BTC and USD figures are reported beside it and decide nothing; they are in different currencies and are not comparable with each other or with it.

### Full series in BTC

| Daily returns | Total return | Sharpe (SE) | Max drawdown |
|---|---|---|---|
| 2010 | -0.7412 | -0.337 (0.430) | 0.8152 |

### Full series in USD

| Daily returns | Total return | Sharpe (SE) | Max drawdown |
|---|---|---|---|
| 2010 | 2.2425 | 0.755 (0.427) | 0.5967 |

## D: does not apply

the carry benchmark: its judged series holds no BTC exposure, so there is no buy-and-hold to beat (section 4D)

**Passes C.**

