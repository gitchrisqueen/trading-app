# Go/no-go results: out of sample, finalists, and the G1 verdict (T26)

**Final verdict for G1 and G2, after the one holdout read:** [2026-12-05-go-no-go-verdict.md](2026-12-05-go-no-go-verdict.md).
This report is the record made before that read and is not changed by it.

Issue #71. This is the results PR that section 5 of the pre-registration
([preregistration.md](../go-no-go/preregistration.md)) asks for **before** the holdout is read. It commits every
out-of-sample (OOS) figure, the finalist of each goal, and the parameter set each takes to the holdout. Backtest only:
no order was placed and nothing talked to an exchange.

Every number below is copied from a command output committed with this PR (under `gng-logs/` and
[2026-12-05-go-no-go-results/](2026-12-05-go-no-go-results/)). The file is named beside each figure or table.

## The answer in short

- **G1, the documented strategy: not shown to be profitable, because it made no trades out of sample.** In all 22
  walk-forward folds no parameter set qualified to trade the test window. A set qualifies only with at least 30
  training trades and a training profit score above 0. None of the 396 training windows (22 folds x 18 parameter
  sets) scored above 0. So the OOS record holds 0 trades, and the verdict table's "too few" row applies. G1 has no
  parameter set for the holdout. Its holdout result is "not run" (section 3).
- **G2: the finalist is the funding-carry benchmark (`g2-carry.run.json`).** It is the only G2 candidate that passes
  every OOS criterion of section 4. Its final verdict depends on the holdout read. Section 5 item 1 allows that read
  only after this PR merges, and a follow-up PR will report it. Read this pass with care. Carry's research-period
  results were known before the pre-registration was written, and its judged series was defined after those results
  were known (section 2, "Already seen"). The OOS stage is therefore not a blind test for carry. The holdout year is
  its only unseen test.
- Every zone strategy failed. G1 and the four zone variants V02, V03, V04 and V08a made 0 OOS trades. The portfolio
  runner (row 8) could not pass by construction (below). Both time-series momentum benchmarks had positive OOS
  Sharpe ratios but failed the buy-and-hold comparison D1 and the deflated Sharpe ratio B1.

## 1. What ran, and where

| Item | Value | Source |
|---|---|---|
| Run commit | `05736f0ccb9946e13ae0c839450672950d9c3ef6` (PR #286, the freeze merge, on the frozen commit `3535ad4`) | `git` in the run checkout; every risk output records it with `dirty: false` |
| Checkout | One dedicated clean checkout, used only for these runs. `git status --porcelain` showed only untracked `eval/trials/gng-*.jsonl` ledgers and ignored outputs | [phase 1 comment on #71](https://github.com/gitchrisqueen/trading-app/issues/71#issuecomment-7402049394); `gng-logs/run-checkout-state.txt` (the same check, read 2026-12-05 05:18 UTC) |
| Data | BTC-PERPETUAL manifest sha256 `6a774aa5...` and funding sha256 `9c54643a...`, equal to the freeze block (ETH-PERPETUAL's too, for row 8) | [phase 1 comment on #71](https://github.com/gitchrisqueen/trading-app/issues/71#issuecomment-7402049394); `gng-logs/run-checkout-state.txt` (`sha256sum` output) |
| Phase 1 (engine runs) | 2026-12-04 05:03:12 to 2026-12-05 04:22:07 UTC. Every command exited 0 | `gng-logs/slot1.status` to `slot4.status` |
| Phase 2 (P1 to P4 scoring) | 2026-12-05 04:52:37 to 04:55:32 UTC, one command at a time, each under `timeout --signal=TERM 4h`, `nice -n 10` | `gng-logs/phase2.status` |
| Host | the freeze host: 8 vCPUs, 31 GiB, Node v22.23.4. This is below machine class `gng-16`, as the freeze block states. No `stuck-handler` line appears in any log | freeze block; `gng-logs/run-checkout-state.txt`: `grep -c stuck-handler` gives 0 for every log in the run checkout (the two large ones uncompressed there), and `zgrep -c` gives 0 for both committed `.log.gz` files |

The phase 2 commands used section 9's ids, writers and logs exactly, in the order costs2x, then stitched-score, then
`eval:risk` for each walk-forward; then `eval:risk` for the three benchmark runs; then one `eval:stats`. Two choices
were not research choices:

- `stitched-score` wrote to `--out gng-logs/stitched-score` (an operational decision of 2026-12-04). Its default
  folder is not git-ignored and would have dirtied the tree, which blocks every later command, the holdout included.
- `eval:risk` was called as `node scripts/eval/risk.js` with the same arguments `npm run eval:risk --` passes.
  `eval:stats` was called through `npm run`, exactly as section 9 writes it. npm printed its two `npm notice` lines to
  standard error (`gng-logs/eval-stats-a1.err`). That file holds nothing else, and in particular no
  `TRIALS_UNDERCOUNTED`.

No command was re-run, and no `-a2` attempt exists. No `--allow-dirty`, `--quiet`, `--seed` or threshold option was
passed.

### What the doubled-cost and stitched-score commands did with all-flat walk-forwards

Every fold of G1, V02, V03, V04 and V08a was flat, so these walk-forwards have no test run. For each of these five:

- `walkforward-costs2x.js` exited 1 with "has no test run: every fold was flat, nothing to re-run". Section 4 says "a
  flat fold stays flat"; the command refuses instead of writing an all-flat result. Example:
  `gng-logs/g1-zones-spec-costs2x-a1.log`.
- `stitched-score.js` then exited 2 ("the doubled-cost file ... does not exist") and wrote nothing.
  Example: `gng-logs/g1-zones-spec-score-a1.log`.
- `eval:risk` exited 0 and wrote its result. C4 is "not computable" in that result.

Under section 4, a criterion that cannot be computed counts as not passing. These are refusals on an empty input, not
stops for a cause outside the strategy and the code, so the re-run rule does not apply and nothing was re-run.
Section 6's "Incomplete" row covers a candidate that did not finish. These five candidates finished: every training
window ran, and the OOS record (0 trades) is fully known from the walk-forward's own output. So the verdicts below use
the "Too few" row. That row is decided by A2 and A3, and their values are known: 0 trades in 0 weekly blocks.

## 2. Evidence table

R = the trade's result in multiples of its planned risk. C1 is the lower bound of the daily Sharpe ratio (Sharpe minus
1.96 standard errors). "n/a" means the command printed no value, with the reason given.

### Zone strategies (R based: sections 4A to 4C)

| Candidate | OOS trades (weekly blocks) | A1 to A7 | C1 (BTC) | C2 | C3 | C4 | B1 DSR | B2 PBO | B3 SPA p | Source |
|---|---|---|---|---|---|---|---|---|---|---|
| **G1** `g1-zones-spec` (18 sets) | 0 (0); 22 of 22 folds flat | not computed (stitched-score error); A2 0 < 100 and A3 0 < 30 fail | n/a: no variance | 0.0000 pass | fail: L = 0 | n/a | n/a: no OOS series | **0.366 > 0.25, fail** | n/a: no OOS series | `g1-zones-spec-a1.log.gz`, `-risk-a1.log`, `eval-stats-a1.json` |
| V02 slow-trend gate | 0 (0); 22 flat | not computed; A2, A3 fail | n/a | 0.0000 pass | fail | n/a | n/a | not applicable (1 set) | n/a | `g2-v02-slow-trend-*` |
| V03 zone-break | 0 (0); 22 flat | not computed; A2, A3 fail | n/a | 0.0000 pass | fail | n/a | n/a | not applicable | n/a | `g2-v03-zone-break-*` |
| V04 funding-decile | 0 (0); 22 flat | not computed; A2, A3 fail | n/a | 0.0000 pass | fail | n/a | n/a | not applicable | n/a | `g2-v04-funding-decile-*` |
| V08a exit engineering | 0 (0); 22 flat | not computed; A2, A3 fail | n/a | 0.0000 pass | fail | n/a | n/a | not applicable | n/a | `g2-v08a-exit-*` |
| V01c portfolio (row 8) | pooled 149, mean -0.379 R (95% -0.651 to -0.129); 24 weeks with a trade exit; both legs halted by the drawdown limit | every criterion counts as not passing, except B2, which is not applicable (freeze block, row 8) | not computed | fail (halt) | not computed | not computed | not computed | not applicable | not computed | `g2-v01c-portfolio-a1.log`; `outputs/runs/gng-g2-v01c-portfolio-a1-pooled/summary.md` |

D1 also applies to V02 (the slow-trend gate). It is "not computable: no test run: every fold was flat"
(`gng-logs/g2-v02-slow-trend-risk-a1.log`).

Row 8 could never have passed. The portfolio command keeps a separate account per leg, and no command at the frozen
commit forms the combined account or scores the pooled trades that section 2 judges it on. The freeze block therefore
fixed, before any run, that every criterion counts as not passing. It was run so that its trials and per-leg results
are on record. Its result is a structural non-pass, not a measured failure. Its pooled figures are shown for
information only.

**Reference only, not a candidate:** `g1-zones-legacy-reference` (every rule switch on `legacy`, one parameter set).
20 of 22 folds were flat; folds 2 and 9 traded. 175 OOS trades, mean -0.025 R, profit score -0.268 R (95% interval
-0.268 to 0.239), 27 weekly blocks. A1 fails at -0.268, A3 at 27, A4 at 25.16% drawdown, A5 (total R not above 0),
A6 at -0.710 and A7 (it beats the market-entry 95th percentile -0.147 but not the entry-cost bound 0.026). C1 is
-0.8182; C3 fails (2020 holds more than half of L); C4 is -1.4153. DSR 1.8e-18. Sources:
`gng-logs/g1-zones-legacy-reference-score-a1.log`, `-risk-a1.log`, `eval-stats-a1.json`. No verdict sentence depends
on it.

### Benchmarks without R (sections 4B to 4D; at least 730 daily returns needed)

| Candidate | Daily returns | OOS Sharpe (BTC) | C1 (BTC) | C2 | C3 | C4 | D1 | B1 DSR (a1; results head) | B3 SPA p | Source |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 tsmom long-short | 2010 | 0.964 | 0.1336 pass | 0.1985 pass | 0.4123 pass | 0.1067 pass | **-0.0496 fail** | **5.2e-05; 1.1e-04 fail** | 0.019 pass (family set of 2) | `g2-tsmom-long-short-risk-a1.log`, `eval-stats-*.json` |
| 2 tsmom long-only | 2010 | 0.990 | 0.1531 pass | 0.1851 pass | **0.5086 fail** (2020) | 0.1345 pass | **-0.0322 fail** | not computed for this run: the family's reported candidate is long-short. Not passing | 0.019 pass (same family set) | `g2-tsmom-long-only-risk-a1.log` |
| 3 **carry** (judged series) | 2010 | judged 4.825 (SE 0.373); full BTC -0.337 | judged **4.0933 pass**; BTC -1.1792 (ranking only) | 0.0130 pass | 0.3707 pass | 4.1083 pass | does not apply (section 4D) | **0.9959; 0.9984 pass** | **0.0016 pass** | `g2-carry-risk-a1.log`; B1 at `families["gng-g2-carry"].dsr.value` (0.99591... in `eval-stats-a1.json`, 0.99838... in `eval-stats-head.json`); B3 at `families["gng-g2-carry"].spa.p_consistent` (0.00159984 in both) |

B2 applies to G1 only (section 4, B2). `eval:stats` still prints a PBO for the two-run tsmom family (0.839); it
decides nothing here. The `perpetual_long` buy-and-hold series used by D1 had a Sharpe ratio of 0.827 (SE 0.430) and a
maximum drawdown of 23.41% over the same 2010 days. Both tsmom runs had higher Sharpe ratios (0.964, 0.990), but
neither difference clears its D1 interval.

Carry beside its judged series, deciding nothing: on the full series in BTC it returned -74.12% (Sharpe -0.337,
maximum drawdown 81.52%); in USD it returned +224.25% (Sharpe 0.755, maximum drawdown 59.67%)
(`gng-logs/g2-carry-risk-a1.log`). The judged series counts only the days that started and ended short, which hedge the
BTC collateral. On those hedged days only, it is funding income minus fees minus hedge error.

**What the judged series leaves out** (section 4C sets every other day to 0; counts from
[carry-transition-days.json](2026-12-05-go-no-go-results/carry-transition-days.json), made by
`carry_transition_days.py` from the run's ledger and `judged-daily.json`). Of 2010 daily returns, 1178 started and ended
short (1177 of them non-zero) and 832 were set to 0. The run made 42 fills: 20 from flat to short, 19 from short to flat, and 3 resizes while
short. 39 of the 42 fills fell on a zeroed day, so their costs are outside C1 to C4, B1 and B3. The doubled-cost C4
doubles only the costs of the 3 fills inside the series. Those 39 fills cost 1.358% of equity in fees, summed over the
fills ($238.44 when each BTC fee is valued at its fill price, so the two figures have different bases), plus about 0.138% in slippage (about $20.37; estimated as 2 ticks per fill). Direction: leaving them out flatters carry.
Size, for information only: charging those fees and that slippage to the judged series on the day of each fill lowers
its Sharpe ratio from 4.825 to 4.674, still an upper bound because hedge error is not charged. The full USD series, which includes those days, has a Sharpe ratio of 0.755. The hedge error and BTC exposure on the part of a transition day spent flat are
not measured: no committed output has a per-day hedge-error series. Section 4C fixes the series, so none of this changes a criterion. Its distribution is skewed (daily skew 3.34,
kurtosis 39.3; weekly skew 2.98, kurtosis 13.96), and the DSR uses those moments. C3 by year (share of total log
return): 2020 0.178, 2021 0.371, 2022 0.002, 2023 0.126, 2024 0.245, 2025 0.078.

## 3. Selection (section 3)

**G1.** The rule: "the parameter set it takes to the holdout is the one selected in fold 22; if fold 22 is flat, the
one selected in the latest fold that was not flat; if every fold is flat, G1 has no parameter set, its holdout run is
not made, and its holdout result is 'not run'". Every fold was flat (`gng-logs/eval-stats-a1.json`,
`flat_folds` 1 to 22). **G1 has no parameter set. Its holdout run is not made.**

Why every fold was flat (per-fold training figures in
[training-g1-zones-spec.md](2026-12-05-go-no-go-results/training-g1-zones-spec.md), from `folds.json`): in every fold,
8 to 18 of the 18 sets had at least 30 training trades, but the best training score among them was below 0 in every
fold (from -0.101 R in fold 9 to -0.610 R in fold 15). Across all 396 training windows, none scored above 0. The same
holds for V02, V03, V04 and V08a (0 of 22 each). The legacy reference had 2 of 22.

**G2.** The rule ranks the included G2 candidates by (1) passes every OOS criterion of section 4 before not; (2) the
higher C1 in BTC; (3) the higher OOS Sharpe ratio in BTC; (4) the lower OOS maximum drawdown in BTC; (5) the order of
the G2 table.

| # | Candidate | (1) Passes every OOS criterion | (2) C1 in BTC |
|---|---|---|---|
| 1 | tsmom long-short | no (D1, B1) | 0.1336 |
| 2 | tsmom long-only | no (C3, D1, B1) | 0.1531 |
| 3 | carry | **yes** | -1.1792 |
| 4 | V02 slow-trend | no (0 trades) | n/a |
| 5 | V03 zone-break | no (0 trades) | n/a |
| 6 | V04 funding-decile | no (0 trades) | n/a |
| 7 | V08a exit | no (0 trades) | n/a |
| 8 | V01c portfolio | no (cannot be computed) | n/a |
| 9 | V13 cost-aware minimum risk | excluded: not tested (freeze block) | |

Only carry passes key (1), so keys (2) to (5) are not needed. **The G2 finalist is carry.** It takes its one fixed
parameter set, `backtests/go-no-go/g2-carry.run.json` (sha256 `ffd3d0c8...`, as the freeze block lists), to the
holdout.

## 4. N, the number of trials (B1)

Section 4 defines N as the number of distinct configurations in the ledger **at the results PR's head commit**. That
ledger holds master's records, including the post-freeze trials (lane C's 4 reproduction trials of #307, written under
writer `netted-entry-anomaly-307`, and the V01d full-range legs). It also holds the `gng-` ledgers this PR adds.

| Where counted | Distinct configurations (N) | Raw records (`new_trials`) | Source |
|---|---|---|---|
| Frozen commit (freeze block) | 110 | 146 | freeze block |
| Run checkout: frozen ledger plus the `gng-` ledgers (the section 9 `eval:stats` run) | 143 | 664 | `gng-logs/eval-stats-a1.json` |
| **This PR's head**: master's ledger plus the `gng-` ledgers, counted by the frozen commit's `eval:stats` | **150** | **672** | `gng-logs/eval-stats-head.json` |
| This PR's head, counted by the head's own `npm run eval:leaderboard` | 150 | 672 | `gng-logs/eval-leaderboard-head.txt`: "N = 150 distinct configurations; 672 raw records, 522 duplicate records" |

B1 is judged at N = 150. Carry's DSR is 0.9984 at N = 150 and 0.9959 at N = 143. Both are above 0.95, so the two
counts lead to the same result. The raw count and the effective number of trials (not computed: "the series do not
cover the same weeks") are reported and not used. N is a count at this PR's head. If master gains trials before this
PR merges, the merge comment on #71 restates N.

## 5. Verdict table (section 6)

| Goal | Finalist | OOS result (section 6, first row that applies) | Holdout result |
|---|---|---|---|
| G1 | candidate G1, **no parameter set** | **Too few**: 0 OOS trades in 0 weekly blocks (A2 needs 100, A3 needs 30) | **Not run**: no parameter set (section 3) |
| G2 | **carry** (`g2-carry.run.json`) | **Passes**: every criterion of section 4 holds | **pending**: read once, after this PR merges (section 5 item 1) |

**G1 sentence (final; the "Too few" row holds for any holdout result):**

> The documented strategy is not shown to be profitable: too few trades to tell (0 out-of-sample trades in 0 weeks;
> the smallest edge this sample can detect is not defined, because there are no trades).

Holdout, for information: not run (G1 has no parameter set).

**G2 sentence:** it depends on the holdout result, so the follow-up PR states it. It will be one of the four "Passes"
rows of section 6, with subject "The G2 finalist, `carry`", filled from `gng-holdout-a1`.

**Added sentences whose condition can be judged now:**

- Benchmark against zone strategy (section 6): "The tsmom long-only benchmark beat every zone strategy tested on the
  shared risk-based measure (Sharpe ratio lower bound 0.1531 against n/a). Trading it instead of a zone strategy
  changes the strategy family, which is the owner's decision." Reading: the best C1 in BTC among the benchmarks
  without stops is tsmom long-only's 0.1531. Carry's BTC C1 is -1.1792; long-short's is 0.1336. No zone strategy
  (G1, V02, V03, V04, V08a, V01c) has a defined C1. Five have zero-variance flat series, and row 8's C1 cannot be
  computed. An undefined value counts as not passing (section 4), so it is read as not above the benchmark's value.
  Note that tsmom long-only itself failed the bar (C3, D1, B1).
- Always: "The tsmom results over the research period were known before this test; the holdout year was their only
  unseen test." The same holds for carry, whose judged series was also defined after its research-period results
  were known (section 2, "Already seen"). The zone variants V02, V03, V04, V08a and V01c also reported research-period
  results in their own PRs, so their OOS stage was not blind either (freeze block).
- Always: the axes left out of the G1 grid (section 2). The G1 verdict is a verdict on the documented strategy **at
  these readings of the gaps**:

| Left out | Stays at |
|---|---|
| Minimum score other than 8 and 9 (`minOddsEnhancerScore`) | 8 (tier 3 covers 9) |
| The two decision-table cells whose zone timeframe is open (spec section 12 item 13) | LTF zone in every cell |
| Profit-zone score with no opposing fresh zone (spec section 12 item 43) | 0 |
| Strength thresholds (`strengthBestAtr`, `strengthGoodAtr`) | 1.5, 1.0 ATR |
| Pivot length (`pivotLen`) | 2 bars each side |
| Freshness touch rule (`freshnessTouch`) | `wick` |
| `trailMode` | `off` |
| `stopBufferTicks` | 2 |

- Not tested: V13, the cost-aware minimum-risk filter (#180). It was merged, but it was excluded under section 2's
  exclusion rule (freeze block, row 9). Its 18 trials count in N. Partial targets (#148), meta-labelling (#102),
  sizing (#104) and zone features (#105) were not G2 candidates.

**Sentences that wait for the holdout:** "No strategy tested passes the bar: none was found." This is added if the
carry holdout result is not "Consistent". "No G2 candidate passes the bar; the documented strategy is the one strategy
found that passes." This cannot apply, because G1 did not pass.

## 6. The holdout read (section 5)

Not made in this PR. Section 5 item 1: "The OOS stage finishes; the results PR commits every OOS figure, the two
finalists and the parameter set each takes to the holdout, and merges. Only then is the holdout read." After this PR
merges, in the run checkout at the freeze merge commit `05736f0`, from its root:

1. Fetch the holdout bars and funding for BTC-PERPETUAL (carry trades BTC only), with no `--from`, so the fetcher
   starts at the instrument's first day, skips the months it already has and keeps `first_bar_ms`:

   ```bash
   node scripts/data/fetch-deribit-history.js --instrument BTC-PERPETUAL --to 2026-12-01T08:00:00Z
   ```

   This changes the sha256 of `data/deribit/BTC-PERPETUAL/1/manifest.json` and of `funding.csv`. The freeze-block
   hashes describe the research data only and no longer apply to these two files. The month files up to 2025-11 are
   not rewritten. `data/` is git-ignored, so the tree stays clean. If the fetch stops partway, run the same command
   again: it skips the months and funding it already holds ([data.md](../data.md)). A fetch reads no holdout data
   through the guard and spends nothing.
2. Check: `git status --porcelain` lists nothing but the untracked `eval/trials/gng-*.jsonl` ledgers (the command
   allows changes under `eval/trials/`; anything else makes it refuse with `TREE_DIRTY` or `CODE_CHANGED`), and
   `npm run eval:holdout` shows `go/no-go reads: 0`.
3. Run the one read, with approval id `ruling-269-2026-12-03`, detached as section 9 says:

```bash
timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/eval/gonogo.js \
  --g1 none --g2 backtests/go-no-go/g2-carry.run.json \
  --approval-id ruling-269-2026-12-03 --id gng-holdout-a1 --writer gng-holdout --out runs \
  > gng-logs/holdout-a1.log 2>&1
```

4. Exit codes ([eval-gonogo.md](../eval-gonogo.md), "The command"): 0 is a finished read, whatever the result says.
   **After any nonzero exit code, run `npm run eval:holdout` first.** The exit code alone does not say whether the read
   is spent: node itself exits 1 on an unhandled rejection, which can happen after the guard call, and a cap or kill
   gives 124, 134 or 137. If `go/no-go reads` is now 1, the read is spent: never run the command again, and report what
   the log and `runs/gng-holdout-a1-result.json` hold. Only if it is still 0, and the log shows one of the refusal codes
   of eval-gonogo.md (`TREE_DIRTY`, `CODE_CHANGED`, `DATA_TOO_SHORT` and the others in its table), was nothing spent:
   fix that cause and run the same command again.

`--g1 none` because G1 has no parameter set (section 3). Carry has no `--g2-candidate` because it is a run config. The
holdout access log showed 0 go/no-go reads before this PR (`gng-logs/run-checkout-state.txt`, `npm run eval:holdout`,
2026-12-05 05:18 UTC). The follow-up PR
commits the access-log line, the log, the result file and the G2 sentence, and closes #71.

## 7. Anchored robustness check (section 4)

Does not apply. Section 4 runs it on "the G1 finalist's one parameter set", only if issue #134 was closed at the
frozen commit. #134 was closed, but G1 has no parameter set (section 3), so there is nothing to run. No anchored
trial was written.

## 8. Risk-limit lines (section 1)

Every `RISK LIMIT` line, by command, limit, window and role, is in
[risk-limit-lines.md](2026-12-05-go-no-go-results/risk-limit-lines.md). That file was made by
`risk_limit_table.py` from the logs. Totals:

| Command | Limit | Role | Lines |
|---|---|---|---|
| G1 `g1-zones-spec` | drawdown (halt) | training | 285 (285 of 396 training windows) |
| G1 `g1-zones-spec` | daily-loss (pause) | training | 271 |
| G1 `g1-zones-spec` | loss-streak (pause) | training | 1942 |
| V02 / V03 / V04 / V08a | drawdown (halt) | training | 12 / 22 / 19 / 22 windows of 22 |
| V02 / V03 / V04 / V08a | daily-loss | training | 3 / 2 / 12 / 9 |
| V02 / V03 / V04 / V08a | loss-streak | training | 111 / 129 / 124 / 111 |
| V01c portfolio | drawdown (halt) | the run (OOS span) | 2: both legs |
| V01c portfolio | daily-loss, loss-streak | the run | 1, 10 |
| legacy reference | loss-streak | training / test / doubled-cost test | 343 / 7 / 7 |

No halt fell in a test window: no G1 or zone-variant fold had a test window. The only halts outside training are row
8's two legs, which fail A4 and C2 for that reason. A training halt changes nothing else (section 1 item 2), but it
matters for reading G1. 285 of 396 G1 training windows stopped taking entries when equity fell 15% below its high, so
their trade counts and scores come from the part of the year before the halt. In those windows a 1%-risk account lost
15% inside 12 months. No `stuck-handler` halt occurred.

## 9. Known limitations, with direction and size

| Limitation | Direction | Size in these runs |
|---|---|---|
| #300: at the frozen commit, an entry fill that reduces a position without flipping it is listed as unfilled in the trade log (fixed on master after the freeze; fixing it in these runs is not allowed) | Trade-log labelling only, not P&L | **0 events.** Counted with master's `netted_entry` counter (#307) over every `gng-` zone run folder: 512 run folders and 36,922 trade-log trades (116 run folders and 14,692 trades outside the G1 walk-forward), by outcome reduced / closed / flipped: 0 / 0 / 0. `anomaly-count-300-307.json` |
| #307: an opposite entry netted against an open position | Mislabels an entry as an exit | 0 events (same count). Every zone config uses `maxOpenPositions` 1 |
| Funding is not doubled in any doubled-cost run (C4, A6) | Flatters C4 for strategies that pay funding | Carry earns funding, so its C4 is not flattered by this; tsmom's C4 may be |
| Machine below `gng-16` (8 vCPUs, 31 GiB) | Could only trip the wall-clock `stuck-handler` limit | None tripped |
| Post-freeze research trials in master's ledger count in N | N errs high, so DSR is lower | 143 to 150; carry's DSR stays above 0.95 at both |
| Lane B's P8 residuals: same-commit amends ignore dirty tree and data; the amend commit is self-asserted; the `run_id` path is dead on a verified ledger; `eval-trials.md` wording; re-check N at the results head | N errs high or by at most the amend count | Master's ledger holds 5 amends (`amended`: 5 in both stats outputs), so these affect N by at most 5. N was re-checked at the results head (section 4) |
| Freeze builder's residuals: row 8 wording (B2 is not applicable to row 8, not failed); ledger completeness checked on one host only; `gng-logs/` might not exist in a fresh checkout; a killed portfolio a1 could leave a partial folder | Row 8: none on the result. Ledger: N could be undercounted if trials were made on another host and never committed | Row 8 is stated as above. The other two did not occur: `gng-logs/` existed, and the portfolio command exited 0 |
| Stitched-score output folder set to `gng-logs/stitched-score` (operational, 2026-12-04) | None | none |
| The costs2x command refuses an all-flat walk-forward instead of writing an all-flat result (section 1 above) | C4, A1 to A7 count as not passing instead of being computed | It affects only candidates with 0 OOS trades, which fail A2 and A3 regardless |
| D1 assumes normal, independent daily returns (section 4D) | Daily returns are fat-tailed, so the interval may be too narrow | tsmom fails D1 even so |
| Carry's judged series is highly skewed and fat-tailed (daily kurtosis 39.3), holds no BTC exposure, and sets 832 of 2010 daily returns to 0 (section 2, "What the judged series leaves out") | Flatters carry. Its Sharpe ratio 4.825 overstates what an investor holding BTC sees: the full BTC series lost 74.12%, and the full USD series has a Sharpe of 0.755. 42 fills (20 flat to short, 19 short to flat, 3 resizes); 39 of them on zeroed days, costing $238.44 in fees (1.358% of equity) and an estimated $20.37 in slippage (0.138%; estimated by `carry_transition_days.py`) outside every criterion | With those costs charged the judged Sharpe is 4.674 (information only). Hedge error on zeroed days not measured: no committed output has a per-day hedge-error series |
| Carry's judged series sets the 832 non-hedged days to 0, so 39 of its 42 fills (the entries to and exits from the short) and their costs are outside every criterion | Flatters carry | Fees 1.358% ($238.44) and slippage about 0.138% (about $20.37) of equity in total; the judged Sharpe 4.825 falls to 4.674 (full USD series: 0.755) when they are charged (information only). Hedge error on those days not measured |
| Carry's DSR (B1) takes its variance pool V from the weekly BTC return-on-equity Sharpe ratios of the other no-R trials, while carry's own series is weekly USD on hedged days (`eval:stats` prints this as a cross-basis note) | Unknown sign; a screen for selection bias, not a like-for-like deflation | DSR 0.9959 to 0.9984 against the 0.95 threshold |
| The G1 sentence's slot `<e>` (smallest detectable edge) cannot be filled with 0 trades; it is written as "not defined" | None on the verdict | A wording departure from the section 6 template, stated here |
| The benchmark-versus-zone sentence reads an undefined zone C1 as not above the benchmark's (section 4: what cannot be computed counts as not passing) | A judgement call: a literal reading gives no comparison and no sentence | The sentence decides nothing |

## 10. What this result will and will not mean (section 7)

- One instrument family and one venue: BTC-PERPETUAL on Deribit (ETH-PERPETUAL only inside row 8). Nothing here says
  anything about other markets, venues or timeframe sets.
- The simulated broker has stated biases ([backtest-simbroker.md](../backtest-simbroker.md), "Known biases"). Stops
  trigger on trade price, where live stops trigger on mark price. There is no queue model, no partial fill, and no
  margin or liquidation. A limit fills only when price trades through it. Funding is valued at the bar open. Fees are
  the plan's assumed rates.
- There are no live fills: every figure is a replay.
- Engine defects still open at the frozen commit are part of the result ([testing.md](../testing.md)). #300 and #307
  were counted above.
- Multiple testing is corrected only for what the ledger records.
- G1's "too few" is a result. It does not say the documented strategy might be profitable if it traded. In no
  training window, at any of the 18 readings, did the strategy earn a training profit score above 0. This was at 1%
  risk, after fees, slippage and funding, and with the risk limits on. The selection rule therefore never let it trade
  out of sample.
- Passing out of sample (carry) is not a verdict. Carry's verdict waits for the holdout year. Even "Consistent" would be
  a reason to start the test-network stage (T27), not to trade real money. Real-money trading is the owner's decision.

## 11. The freeze diff (section 8)

The diff from the frozen commit `3535ad4` to the freeze merge `05736f0` touches only the freeze block, the five
conditional configs and the one `.gitignore` line. Output:
[freeze-diff-check.txt](2026-12-05-go-no-go-results/freeze-diff-check.txt). It has 7 files. All 3 hunks of
`preregistration.md` are inside the freeze markers. The `.gitignore` change is `+/gng-logs/`. No other file changed.

## 12. Files in this PR

- `eval/trials/gng-*.jsonl`: the 14 `gng-` ledgers written by the runs.
- `gng-logs/`: every phase 1 and phase 2 log and status file, added with `git add -f` (section 9). The two largest
  logs, `g1-zones-spec-a1.log` (6,123,646 bytes) and `g1-zones-legacy-reference-a1.log` (6,809,818 bytes), are stored
  gzip-compressed (`.log.gz`) to keep this PR small. Their sha256 before compression is in
  [sha256-uncompressed.txt](2026-12-05-go-no-go-results/sha256-uncompressed.txt). Also
  `gng-logs/stitched-score/` (the one score that was written), `eval-stats-a1.json` and `.err` (the section 9 run), and
  `eval-stats-head.json` and `.err` (the frozen commit's `scripts/eval/stats.js`, run in the run checkout with the same
  `--runs`, `--walkforward` and `--json` arguments plus `--dir` pointed at this PR's ledger).
- [2026-12-05-go-no-go-results/](2026-12-05-go-no-go-results/): the tables above, with the four scripts that made
  them (`risk_limit_table.py`, `training_summary.py`, `count_anomalies.js`, `carry_transition_days.py`). `outputs/` holds each walk-forward's
  `report.md`, `metrics.json`, `folds.json`, `progress.json`, `config.json`, its `risk/` output and any `costs2x.json`.
  It also holds each run's `report.md`, `metrics.json`, `manifest.json` and `risk/` output, carry's
  `judged-daily.json` and `fills.json` (the 42 entries of type `fill` from its `ledger.json`, unchanged), and the
  portfolio's pooled summary.
- Not in this PR: the per-window run folders (ledgers, requests and trade logs, about 3.7 GB). They stay in the run
  checkout, and every ledger in them is summarised by its trial record in `eval/trials/`.

### Reproduce the tables

`R` is `docs/reports/2026-12-05-go-no-go-results`. The first four rows run from the root of a checkout of this PR's
head (it has `R` and `gng-logs/`), after `gunzip -k gng-logs/*.log.gz`. The training summary and the carry row need only
files under `R/outputs/`. The RISK LIMIT and #300/#307 rows need the run checkout's `walkforward/` and `runs/` folders
(not committed): copy `R` there, or run them in the run checkout with `R` pointing at this PR's copy. The stats rows
name their own working directory.

| Table | Command | Output |
|---|---|---|
| RISK LIMIT lines | `python3 R/risk_limit_table.py gng-logs` | `R/risk-limit-lines.md` |
| Training summary of a walk-forward | `python3 R/training_summary.py R/outputs/walkforward/gng-<name>-a1/folds.json` (the same file as the run checkout's `walkforward/gng-<name>-a1/folds.json`) | `R/training-<name>.md` |
| #300 and #307 counts | in the run checkout: `node R/count_anomalies.js . <this PR's checkout>/src/backtest/tradelog.js` (any commit with #300 and #307) | `R/anomaly-count-300-307.json` |
| Carry's zeroed days | `python3 R/carry_transition_days.py R/outputs/runs/gng-g2-carry-a1/fills.json R/outputs/runs/gng-g2-carry-a1/judged-daily.json` (both committed; in the run checkout, `runs/gng-g2-carry-a1/ledger.json` in place of `fills.json` gives the same output). `fills.json` was made with `python3 -c "import json; l=json.load(open('runs/gng-g2-carry-a1/ledger.json')); json.dump([e for e in l if e.get('type')=='fill'], open('fills.json','w'), indent=1)"` | `R/carry-transition-days.json` |
| `gng-logs/eval-stats-a1.json`, `.err` (section 9) | in the run checkout at `05736f0`: `npm run eval:stats -- --runs runs --walkforward walkforward --json > gng-logs/eval-stats-a1.json 2> gng-logs/eval-stats-a1.err` | those two files |
| `gng-logs/eval-stats-head.json`, `.err` | in the run checkout at `05736f0`, where `<head>` is a separate checkout of this PR's head (its `eval/trials/` holds master's ledgers and the 14 `gng-` ledgers; the run checkout's own untracked ledgers are not read, because `--dir` points away from them): `node --max-old-space-size=12000 scripts/eval/stats.js --dir <head>/eval/trials --runs runs --walkforward walkforward --json > gng-logs/eval-stats-head.json 2> gng-logs/eval-stats-head.err` | those two files |
| `gng-logs/eval-leaderboard-head.txt` | in a checkout of this PR's head, after `npm ci`: `{ echo '$ npm run -s eval:leaderboard   (at this PR head, with the go/no-go ledgers)'; npm run -s eval:leaderboard; } > gng-logs/eval-leaderboard-head.txt 2>&1` | that file; the command also writes the git-ignored `eval/leaderboard/` |
| Freeze diff | the commands printed at the top of each block of `R/freeze-diff-check.txt` | `R/freeze-diff-check.txt` |

Each script reads only its inputs and prints to standard output. None runs a backtest or reads holdout data.

## Addendum 2026-12-07: markets tested

This addendum was added after the report merged. It changes no sentence, number or verdict above.

Every supply/demand (zone) result in this report, and in the verdict that follows it, was measured on BTC-PERPETUAL
(Deribit); ETH-PERPETUAL was used only for the portfolio row. None was measured on the futures markets the method
reportedly was taught on: E-mini S&P 500 (ES), E-mini Nasdaq-100 (NQ) and gold (GC) futures. The strategy document
names no market. So these results say nothing, in either direction, about how the method performs on ES, NQ or GC, and
a "no-go" for the zone strategy here is a result for BTC-PERPETUAL only. Issue #403 tracks the research: a CME data
cost quote for the owner ([quote](../research/cme-futures-data-quote.md)) and a session model for those markets
([session model](../research/futures-session-model.md)). No futures data has been bought and no futures backtest has
been run.
