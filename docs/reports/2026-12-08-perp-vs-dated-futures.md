# Perpetual vs dated BTC futures, research-period backtest (2026-12-08)

Backtest only. Nothing here talks to an exchange or places an order. This is part D of
[#402](https://github.com/gitchrisqueen/trading-app/issues/402), issue
[#411](https://github.com/gitchrisqueen/trading-app/issues/411). It uses the research period only (2019-05-01 to
2025-12-01, end excluded): no holdout was read. It is **not pre-registered**, tunes nothing, and its four runs are four
logged trials in the family `t27-402d-perp-vs-dated`.

## Read this first

1. **The four runs do not compare like with like, so this report claims no difference between the perpetual and the
   dated future.** Every run was stopped by the engine's own 15% drawdown limit within the first 10 months of a
   6.6-year window, on a different date each time (section 3). After its halt a run trades nothing, so the runs
   traded 22, 44, 82 and 301 days, not the same window.
2. **Most entry orders on the dated future were refused by the simulated broker for an off-grid price** (88% to 89% of
   order requests, against 17% and 44% on the perpetual). The cause is the engine's entry prices against a 2.5 USD
   tick (section 4). This is a property of the engine and the contract's tick, not of the market.
3. Every trade count is small (23 to 57). All four mean R values are negative. None of the runs shows an edge, and none
   shows that the dated future is better or worse than the perpetual.
4. What the runs do show: the whole path (fetch, back-adjusted series, rolls, trial ledger) works on 6.6 years of real
   Deribit history; the measured size and time of the dated fetch; and the size of the basis between consecutive
   quarterlies (sections 1 and 5).

## 1. What was run

| Item | Value |
|---|---|
| Code | commit `a11632069a3d5301df88b72238fd5cf1bda75376` (master `d8cb0ce` plus the four config files in `backtests/perp-vs-dated/`). Every trial record says `dirty: false` |
| Window | replay 2019-05-01 to 2025-12-01 (end excluded), 3,464,640 one-minute bars in every run. Data loaded from 2019-01-27 08:00 UTC (the 93-day warm-up) |
| Parameters | the engine defaults, `startingEquityBTC` 1, no setting changed after any result. Daily preset (HTF `1D`, ITF 60, LTF 15) and hourly preset (60, 15, 5) |
| Costs | the broker defaults, the same for all four: 2 ticks of penetration and slippage, maker 0.00015 and taker 0.00035, same-bar mode `pessimistic`. Contract size 10 USD on both. The perpetual takes its fees from the broker default and the dated spec carries the same values; both are today's values applied to the whole history (Deribit's API does not version them). The tick differs: 0.5 USD (perpetual) and 2.5 USD (dated) |
| Perpetual data | BTC-PERPETUAL 1-minute candles fetched 2026-12-03, manifest sha256 `6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1`, funding file sha256 `9c54643add2e8e78a65fb78c5da68912eb256be52f7cb195dc6e7479eec088d0` (the same files as the [first baseline](2026-12-03-first-baseline.md)) |
| Dated data | 29 quarterly contracts, `BTC-28DEC18` to `BTC-26DEC25`, fetched 2026-12-08 with `npm run fetch:deribit -- --dated --from 2018-12-01 --to 2025-12-01`. Combined manifest sha256 `5e26ee17d31ba418547e9b8ac78b9f9b5aead9b4123ea4eca4daff4c895748fb`. 112 monthly files, 3,762,720 rows, 0 gaps in every month file |
| Funding | the perpetual runs use the historical funding series (`fundingHistory`); the dated runs have none, as dated futures pay no funding. This is the one intended difference besides the contract |

Configs: `backtests/perp-vs-dated/{perp,dated}-{daily,hourly}.json`. Each run went through `npm run backtest` with
`--writer t27-402d-perp-vs-dated`; the ledger file is `eval/trials/t27-402d-perp-vs-dated.jsonl` (8 records, 4
started and 4 finished).

| Run id (`t27-402d-...`) | Trial id | Config sha256 | Ledger sha256 |
|---|---|---|---|
| `perp-daily` | `tr_9196e4bb346dd0b8` | `9077656dde795d43cf890c12c403986145402a154349aa107597cdad82d12856` | `8919bd1cd40539279ecc71b111c198d64866c4541d360e1d6279499a5c228f34` |
| `perp-hourly` | `tr_05b6513a2a496fc2` | `8ae5c43584267e0ad766207cd8ecc75fcbef39d25fc608ce5441aac9b17746de` | `fa7da7859897ac858af5176cf59884da194d49de238afecdb5fbc88c6984a054` |
| `dated-daily` | `tr_ebfa4e8ad4b50cb9` | `75317e5d3e6ba2942abf0faa646e3a358977467c58bca4b54991a2b672dbae0f` | `d3f0cabe96712d53f6f3e6766ec2a3a81a4c8687ea1b7625dd5ee9864d573a7c` |
| `dated-hourly` | `tr_eb5ee68270ef4bed` | `afa3d2618ff6a98c986d243e4049461555356882681a5ac1efc5a7a29dbe23d3` | `b760a1acd9c4d31d9f8675edb54da4fc82a897149d6729f0697395f70f5009fa` |

### The dated fetch, measured (the estimate in `docs/dated-futures.md` was about 700 calls and 150 to 200 MB)

- **Time:** about 7 minutes (started 04:46:57 UTC, last log line 04:54:08 UTC on 2026-12-08), at the default 250 ms
  pause, under `nice`, once, with no retry.
- **Size:** about 186 MB (`du` byte count, directory entries included) for the 29 contracts: 112 month files, the
  manifests and `instrument.json`.
- **Calls:** the fetcher does not count calls. At up to 5,000 candles per call the 3,762,720 rows need at least 795
  (the sum over the month files of rows divided by 5,000, rounded up). The true count is at least that.
- **Holdout:** the range passed the holdout guard as a research read, and no byte at or after 2025-12-01 was fetched.
  The last contract, `BTC-26DEC25`, is fetched to 2025-12-01 only.

## 2. Results as produced

R is the net result of a round trip over the risk at the planned stop. Return, drawdown and Sharpe are from the daily
equity points over the whole window, so they include the flat time after the halt. Win rate and mean R: n is the
trade count. Standard errors of mean R are in brackets.

| | perp daily | dated daily | perp hourly | dated hourly |
|---|---|---|---|---|
| Trades (R metrics) | 23 | 57 | 30 | 23 |
| Win rate | 13.0% | 19.3% | 6.7% | 8.7% |
| Mean R | -0.593 (0.291) | -0.544 (0.229) | -1.053 (0.204) | -1.200 (0.273) |
| Total R | -13.65 | -31.01 | -31.58 | -27.59 |
| Profit factor | 0.39 | 0.51 | 0.16 | 0.17 |
| Fees (R) | 2.39 | 10.35 | 8.12 | 5.86 |
| Fees (BTC) | 0.01823 | 0.06135 | 0.03790 | 0.02828 |
| Funding (BTC, negative is paid) | +0.00008 | 0 (none) | -0.00030 | 0 (none) |
| Roll cost (BTC) | n/a | 0.00280 | n/a | 0 |
| Total return, BTC (whole window) | -12.84% | -15.22% | -15.16% | -15.40% |
| Max drawdown (daily points) | 14.33% | 15.22% | 15.16% | 15.40% |
| Sharpe (daily, whole window) | -0.89 | -0.60 | -1.08 | -1.35 |
| Fills | 46 | 116 | 60 | 46 |

All four runs report fewer trades than the go/no-go floor of 100. The 95% bootstrap interval of the dated daily mean R
(-0.958 to -0.095, 30 weekly blocks) excludes zero; the other three intervals are marked unreliable by the report
command (fewer than 30 weekly blocks). A negative mean R over a few dozen trades, stopped by a risk limit, is the
result of this engine at its defaults in those months, not a result about the contract. The four intervals are not
corrected for multiple looks.

## 3. The drawdown halt: why the windows differ

The engine's risk limits halt a run when equity falls 15% below its high-water mark. The `finished` trial records hold
the halt:

| Run | Halt time (UTC) | Equity at the halt (BTC) | Days traded from 2019-05-01 |
|---|---|---|---|
| `perp-daily` | 2019-07-22 17:04 | 0.8716 | 82 |
| `perp-hourly` | 2019-05-23 05:14 | 0.8484 | 22 |
| `dated-daily` | 2020-02-26 05:00 | 0.8523 | 301 |
| `dated-hourly` | 2019-06-14 00:05 | 0.8508 | 44 |

The replay then goes on to 2025-12-01 with no new trading: 2,407 daily equity points (2,406 days), of which at most 301
days had a position opened. The "days traded" are not exposure windows: the equity at the end of the window differs from
the equity at the halt by up to 0.5 percentage points in two runs (`dated-daily` -15.22% against a halt equity of
0.8523 BTC; `dated-hourly` -15.40% against 0.8508), and this report did not investigate why. Consequences:

- The windows that produced the numbers are 22 to 301 days long, in different months. The one period all four runs
  traded is 2019-05-01 to 2019-05-23, shorter than a month; no table here is restricted to it, as it holds almost no
  trades.
- The `perp` runs' funding is the funding of the days they traded: 82 and 22 days, at low exposure. The dated runs'
  one booked roll (below) is the only roll cost. Neither figure says what funding or rolls cost over a full period.
- Lifting or changing the limit would be a different run set (a new family and a pre-registered question). It was not
  done here: the brief asked for defaults and no tuning.

## 4. Orders refused for an off-grid price

Every refusal in these runs is an entry limit order refused with `price ... must be a positive multiple of tick ...`.
The engine computes entry prices on a 0.25 USD grid; the broker requires the contract's tick.

| Run | Order requests | Refused (off-grid entry) | Share |
|---|---|---|---|
| `perp-daily` (tick 0.5) | 104 | 18 | 17% |
| `perp-hourly` (tick 0.5) | 212 | 93 | 44% |
| `dated-daily` (tick 2.5) | 1,927 | 1,695 | 88% |
| `dated-hourly` (tick 2.5) | 760 | 674 | 89% |

The dated futures' 2.5 USD tick refuses far more of the engine's entries than the perpetual's 0.5 USD tick, so the two
legs do not take the same entries. The dated back-adjusted prices are on the tick grid by construction
(`docs/dated-futures.md`, "Two price spaces"); the refusals come from the engine's own entry price. The rejection
lists are in the run folders' `rejections.json` (not committed: large). This is reported, not fixed here.

## 5. Funding versus roll costs

What the runs booked:

- **Perpetual funding in the traded days:** +0.00008 BTC received (daily preset, 82 days) and -0.00030 BTC paid
  (hourly preset, 22 days). Too small, over too few days, to say anything about a full period.
- **Dated roll cost:** one roll was booked in the four runs: `dated-daily` held a short position across the roll from
  `BTC-27SEP19` to `BTC-27DEC19` on 2019-09-20 08:00 UTC, size -17,330 USD. Cost: fee 0.00117 BTC plus slippage
  0.00162 BTC, 0.00280 BTC in all (0.28% of the starting equity). `dated-hourly` booked none. A roll-slippage
  sensitivity run (named in [#468](https://github.com/gitchrisqueen/trading-app/issues/468)) was not run: one booked
  roll cannot move any result in a way worth a trial.
- **The basis is not a roll cost.** The gap between the two contracts at a roll is in the two prices
  (`docs/dated-futures.md`, "What a roll costs").

A descriptive figure that is not a trial, and holds for a constant long position, not for these runs (computed once on
2026-12-08 by hand from the same files, not reproduced by CI; simple sums, not compounded):

| | Over the window | Per year |
|---|---|---|
| Perpetual funding a constant long pays: the sum of the `interest_1h` column of `funding.csv` over the 57,741 hourly rows with `time_ms` after 2019-05-01 00:00 UTC and at or before 2025-12-01 00:00 UTC | 55.7% of notional | about 8.4% (6.59 years) |
| Basis a constant long pays by rolling: the sum of `-gap / from_price` over the 26 entries of `dated.rolls` in the `dated-daily` run's `manifest.json` (rolls from 2019-06-21 to 2025-09-19; `gap` is old minus new) | 48.4% of notional | about 7.3% (the same 6.59 years) |

The two are of the same order. They are measured on different things (funding accrues hourly on the position; the basis
is the price difference between consecutive quarterlies at each roll), so they are not a like-for-like cost, and they
say nothing about which contract a strategy makes more money on.

The 26 gaps, `old - new` at the reference minute (07:59 UTC, the roll's last common minute) as a share of the old
price: 23 negative (the next quarterly dearer, contango) and 3 positive; median -1.57%, from -6.03% to +0.55%. The
back-adjusted level never goes to zero (`min_adjusted_low` 2,914.25 USD), so the guard asked for in #468 is not
reached in this range. The reference minute of every roll is the one just before the Friday 08:00 UTC settlement
(`docs/dated-futures.md` warns that a stale bar there moves every later price); this report did not check the 26
reference bars one by one. Each reference time and price is in the roll list of the `dated-daily` run's
`manifest.json`.

## 6. Residuals that touch these numbers

- [#469](https://github.com/gitchrisqueen/trading-app/issues/469) (a trade that spans a roll): one trade of the 57 in
  `dated-daily` spans a roll (the short above), none in `dated-hourly`. Its risk and excursions are the ones #469
  describes. No total, mean or count in this report is changed by it beyond that one trade's own R.
- [#468](https://github.com/gitchrisqueen/trading-app/issues/468): the adjusted level stayed positive, there is one
  logical instrument, and the slippage sensitivity was not run (above). No number here depends on it.

## 7. What this does and does not show

It shows:

- The dated fetch costs about 7 minutes and about 186 MB for 29 contracts (at least 795 calls), against an estimate of
  about 700 calls and 150 to 200 MB.
- The dated path runs six years of real contracts, rolls included, through the trial ledger without error.
- With the engine's defaults, a 15% drawdown halt ends every one of the four runs in 2019 to early 2020.
- The engine's off-grid entry prices make a 2.5 USD tick refuse about nine in ten order requests.

It does not show:

- Whether the perpetual or the dated future suits the strategy better. The runs differ in window, in refused entries
  and in funding.
- Any edge, in any run (mean R is negative in all four, on 23 to 57 trades each).
- Anything after the halt dates, or about costs over a full period.
- Anything about the holdout, which was not read.

A fair comparison needs the refusals and the halt understood first, then a pre-registered question and a new family.

## 8. To reproduce

1. **Data.** `npm run fetch:deribit -- --instrument BTC-PERPETUAL --to 2025-12-01` (no `--from`: the default is the
   instrument's creation day, which gave the month files from 2018-08; the same command writes `funding.csv`, as in the
   [first baseline](2026-12-03-first-baseline.md)) and `npm run fetch:deribit -- --dated --from 2018-12-01 --to
   2025-12-01`. Compare `data/deribit/BTC-PERPETUAL/1/manifest.json` and `data/deribit/BTC-PERPETUAL/funding.csv`
   (`sha256sum`) with the hashes in section 1. The dated manifest hash is the `data` hash in each dated run's
   `manifest.json`. The venue can revise history: a differing hash means different data, so record the new hashes and
   do not compare the results with this report. The raw data is not archived, so these hashes detect a revision and
   cannot restore the inputs.
2. **Code.** The numbers come from commit `a11632069a3d5301df88b72238fd5cf1bda75376`, which is on the branch of PR
   [#491](https://github.com/gitchrisqueen/trading-app/pull/491) and will not be on master after a squash merge. Get it
   with `git fetch origin pull/491/head`. Master moved after it: `scripts/backtest/run.js`, `src/backtest/runner.js`
   and `src/backtest/datedrun.js` changed (futures runs of other issues), so a later master is not the code that
   produced these figures until a run shows the same ledger hashes.
3. **Runs.** From a clean tree (the command refuses a dirty one), once per name `perp-daily`, `perp-hourly`,
   `dated-daily` and `dated-hourly`: `node --max-old-space-size=12000 scripts/backtest/run.js --config
   backtests/perp-vs-dated/<name>.json --run-id repro-<name> --writer repro-<name>`. Use your own run id and writer.
   The committed writer `t27-402d-perp-vs-dated` is not for a re-run: a second run appends to its chain and the merged
   view counts it as a repeat (`docs/eval-trials.md`, "Concurrency and merges"); the committed ledger must stay
   untouched, and a run id that already exists in `runs/` is refused. The heap flag was used for all four runs. Measured
   on 2026-12-08, not reproduced by CI: the replay took 6 minutes (`perp-daily`), 47 (`perp-hourly`), 5
   (`dated-daily`) and 34 (`dated-hourly`), with other jobs on the host. A re-run on the same code and data is expected to give
   the same ledger sha256 as in section 1; this was not tried.
4. **Where each table comes from.** Section 2: the run writes `report.md` and `metrics.json` into its run folder (the
   figures are in `metrics.json`; `npm run backtest:report -- runs/<run id> --seed 1 --reps 10000` makes them again).
   Section 3: the `halt` field of each `finished` record in `eval/trials/t27-402d-perp-vs-dated.jsonl`. Section 4:
   `summary.order_requests` in the run's `manifest.json`, and the number of entries in its `rejections.json`. Section
   5: `dated.roll_fee_btc`, `dated.roll_slippage_btc`, `dated.roll_cost_btc` and `dated.rolls` in a dated run's
   `manifest.json`, the funding figures in `metrics.json`, and the two sums by the formulas in that section.
5. `npm run eval:trials` verifies the ledger and shows the four trials and their halts.
