# Portfolio gng-g2-v01c-portfolio-a1

Independent accounts per leg; the pooled row pools R multiples by exit time (docs/backtest-portfolio.md).

| Leg | Run | Instrument (settles in) | Timeframes | Range | Status | Trades with R | Mean R | 95% interval | Smallest provable edge (R) |
|---|---|---|---|---|---|---|---|---|---|
| leg 1 (BTC-PERPETUAL daily) | gng-g2-v01c-portfolio-a1-01-BTC-PERPETUAL-daily | BTC-PERPETUAL (BTC) | daily (1D / 60 / 15) | 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z | finished | 59 | -0.372 | -0.776 to 0.057 | 0.632 |
| leg 2 (ETH-PERPETUAL daily) | gng-g2-v01c-portfolio-a1-02-ETH-PERPETUAL-daily | ETH-PERPETUAL (ETH) | daily (1D / 60 / 15) | 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z | finished | 90 | -0.384 | -0.783 to 0.013 | 0.575 |

| Pooled | | | | 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z | | 149 | -0.379 | -0.651 to -0.129 | 0.413 |

## Weekly overlap

Weeks with a trade exit: 24. Weeks with exits from two or more legs: 6, holding 79 of 149 trades (53.0%). Per week: weeks.csv.

| Leg A | Leg B | Weeks compared | Weeks both traded | Correlation of weekly R |
|---|---|---|---|---|
| leg 1 (BTC-PERPETUAL daily) | leg 2 (ETH-PERPETUAL daily) | 288 | 6 | -0.176 |

## Assumptions

- Independent accounts: each leg has its own simulated broker and its own deposit in its settlement currency. No balance, margin or position limit is shared, and no combined equity curve is claimed.
- Pooling R assumes every leg risks the same share of its own equity per trade (the same sizing settings), so one R means the same bet on every leg.
- Correlation is not removed: BTC and ETH move together, and one instrument on two timeframe sets trades the same moves. The pooled trade count overstates the independent evidence; the weekly overlap and the weekly R correlation show how much. The block bootstrap resamples whole weeks of the pooled series, which keeps trades of one week together but does not remove dependence across weeks.
- The pooled figures exist only when every leg finished. A failed leg is a trial in the ledger, not a hole to pool around.
