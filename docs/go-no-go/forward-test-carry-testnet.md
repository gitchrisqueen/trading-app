# Forward test of the funding-carry strategy as a paper test on Deribit's main-market public data: pre-registration

Issue #72 (T27); amended for paper mode by #336. The go/no-go test ([preregistration.md](preregistration.md)) ended
with one strategy passing its bar: the funding-carry benchmark, judged on its hedged days
([verdict](../reports/2026-12-05-go-no-go-verdict.md)). On 2026-12-05 the owner chose the next stage: pre-register a bar
for the **whole account**, then run carry forward as a blind test for at least eight weeks. Real-money trading stays
off until this test passes and the owner decides.

**Amendment (#336).** PR #335 (`d9eb306`) fixed this test as orders on Deribit's test network. PR #335 found that the
test network cannot judge carry (section 1.2: its funding correlates 0.054 with the main market's). On 2026-12-05 the
owner decided the test runs as a **paper test** instead: the owner's decision of 2026-12-05 (approval id
`ruling-279-2026-12-05`). The runner reads the main market's **public** data, places no order, holds no key and
calls no test network. Every decision and every paper fill is logged, and the account is rebuilt at main-market prices,
funding and the frozen fees. This amendment is made before the freeze block is filled and before point 0, so no
result of either version has been seen. The file name is kept so that existing links stay valid. A short test-network
order check is added **only if this paper test passes**, before any live decision; it is out of scope here and needs
its own pre-registration. What the amendment removes, and why, is in "The amendment record" below.

This document is written before any code for the test exists and before any decision. It fixes what runs, which series
decides, how long the test lasts, when it may stop, the pass bar, the paper fill rules, the record format, and the
sentence for every outcome. Writing it placed no order, used no API key and read only Deribit's public API (`public/`
methods, no account).

## The answer in short

- **Carry runs as a paper test on the main market's public data.** Each day at 08:00 UTC the runner reads the main
  market's hourly funding and 1-minute prices, makes the frozen rule's decision, and logs a paper fill at a price, fee
  and funding fixed in section 1.5. No order is sent anywhere. The test network is not used: its funding is a
  different series (hourly correlation 0.054, section 1.2), so it could not judge carry's income.
- **What decides:** the paper account's whole-account equity in USD and in BTC, every day, including flat days, every
  fill and every cost (section 2). The paper account starts with **1 BTC**, the frozen config's `startingEquityBTC`.
  The hedged-day series of the go/no-go test is reported beside it and decides nothing.
- **How long:** at least 8 weeks (56 days); then it ends at the first daily point after a completed round trip; hard
  cap 26 weeks (182 days). In the current funding regime it will most likely run the full 26 weeks (section 3.1). No
  stop for success. Early stops only on the risk limits and operational failures of section 3.
- **The pass bar** (section 4) checks five things. F1: the logged decisions are the frozen rule's. F2 and F3: the paper
  account's return and drawdown agree with the frozen backtest replayed over the same weeks, within a tolerance fixed
  here; these check the live runner, not carry's economics. F4: the income net of every cost is at least 0. F5: the
  whole-account drawdown is at most 30%, in USD and in BTC. Checks E1 to E4 on the runner and its ledger also apply. F5
  depends mostly on BTC's path: replaying the rule, it would have failed on 34.4% of out-of-sample windows and on none
  in the holdout year (section 4.2), and such a fail is reported as a market-path fail.
- **What a paper test cannot show:** real fills, queue position, rejections, outages and margin behaviour. It tests
  that the runner implements the rule and that the rule's income covered its costs on data that did not exist when this
  was written. Section 4.4 says what a pass does not mean.
- **Before the test can start**, the public data reader, the paper runner, the ledger and daily snapshots, the risk
  limits and alerts, a holdout-guard purpose for the post-test read, an evaluation command, the unit and runbook, and a
  liveness watcher must be built (section 9). Nothing from #72's test-network checklist is needed (section 5.4).

## The amendment record

What this amendment removes from PR #335's version. Each item is marked again where it used to stand.

| Removed | Why |
|---|---|
| Test-network orders, order confirmation and the `private/` reads of equity, position, fills and the transaction log | The test is paper: no order exists, so nothing needs confirming or reconciling against an exchange account |
| The dedicated test-network subaccount, the API key, the 1Password item and the `EnvironmentFile=` for the key (decision O3) | The runner holds no key. It reads public data only. The ledger can hold no account identity because none exists |
| The smoke subaccount and the `--smoke` check | They exercised a real order path that no longer exists |
| The flatten command (old section 9, item 9) | There is no exchange position to flatten. A stop closes the **paper** position by a logged paper fill, or, when the runner is dead, the evaluation closes it (section 3.4) |
| The `test.deribit.com` host check, and the "account under test" preflight | The only host is the main market's public endpoint, which must be exactly `www.deribit.com` (section 6) |
| Series A (the test-network account) | The paper account is the account that is judged. It takes the letter B; C keeps its letter, so every reference stays valid |
| Check E3 (ledger against the exchange's transaction log), the order and fill-confirmation parts of E2, and the exchange part of E4 | They need real fills. E3 is replaced by a rebuild check on the paper account (section 4.1) |
| Risk limit RL3 (exchange margin) | There is no exchange margin to read. RL1 bounds the position instead |
| Operational failure parts: the account check at point 0 for the test network, the test network unreachable, the key rejected, the account reset (inside OF5) | None exists in paper mode. OF5 now checks the paper account's fixed start and the main market's public API |
| Need for #313 (order rejections) and #331 (subscribe alerts) before the start | The runner sends no order and subscribes to nothing. Both stay open on #72 for the zone engine |

What is kept: F1 to F5, the start rule (point 0 not before 2026-12-09 08:00 UTC and at least 24 hours after the
forward freeze PR merges), the 56-day minimum and the 182-day cap, and every stop rule. RL and OF items change only
where they named orders, keys, an exchange account or the test network (sections 3.2 and 3.3).

**Errata of 2026-12-05 (#351).** Made before the freeze block is filled and before point 0, so no result of the test
has been seen. It records two things: the coordinator's rulings of 2026-12-05 on gaps in the text above (items 1 to 26
of #351, and its follow-up comments), and the interfaces as merged: the reader (PR #347, `605c5c6`), the ledger (PRs
#348, `afa65cb`, and #357, `d6d1ec7`), the paper-account module (PR #350, `1505459`) and the holdout guard (PRs #341,
`01f5bf2`, and #355, `b9ca33b`). It adds no criterion, moves no threshold of section 4 and changes no number of
sections 1.1 and 1.5. The freeze block stays unfilled.

| Where | What the errata records |
|---|---|
| 1.4, 1.5 | Decision tries are on a 10 s grid from 08:00:05, plus one final try at exactly 08:01:50 |
| 3.1 | OF5 at point 0 checks the ledger before the first point-0 try and the account after the read. A kill switch before point 0 may write `stopped` |
| 3.2 | RL1 checks the position the decision leaves. RL4 wins over OF2 for a stray rebalance fill over 10 USD. RL5 on a restart or stop snapshot uses the last daily value. One stop-bar rule. A stop during a restart writes no close. An owner stop writes an `ALERT` line only |
| 3.3 | OF3 compares the snapshot with the position rebuilt from the fills recorded before it. OF4's clean-tree check runs in the unit's `ExecStartPre=`. OF2 found at start: `ALERT` and exit 0 |
| 3.4 | `operator:RL3` and `operator:RL6` are owner lines. The stop causes are exactly the ledger's set |
| 4.1 | E3 compares only the points that have a runner snapshot |
| 5.1, 6 | The runner constants held in the hashed config. The restart-read deadline of 300 s. A missed day caused by a late start is a `read-failed` alert |
| 5.3 | The reader as merged (path, export, limits, window, bad-shape throw, no retries). The ledger as merged (path, `records(kind)` public, allowlists, null rules, `stopped.lastSnapshotSeq`, stop causes, flat `averagePrice` 0, decision fields of a hold or skip day). Bar T's funding is charged on the position held before the fill |
| 9 | The same interface details in the build items |
| 10 | The freeze block's exact format as the holdout guard now reads it. The 64-character id cap and the log lock |

**Errata 2 of 2026-12-05 (#363).** Made, like the first, before the freeze block is filled and before point 0. It
records the coordinator's rulings of 2026-12-05 on six gaps the reviewers of the first errata found. It adds no
criterion, moves no threshold and changes no number of sections 1.1, 1.5 or 4. The freeze block stays unfilled. The
last two rows of the table were added by #366 on the same day, also before the freeze block is filled: they are not
among those six rulings. The second of them changes how E4 is evaluated: E4 now makes two checks per restart alert (the count check of
restart snapshots against restart alerts is made once per ledger, not per alert).

| Where | What errata 2 records |
|---|---|
| 3.1, 6 | A kill-switch file present at a start: with no ledger, nothing is written (an `ALERT` line, exit 0, no ledger created); with a ledger that has no `stopped` record, `stopped` is written with the file's cause, then exit 0 (before point 0 only; at or after point 0 the stop procedure of section 3.2 runs first, see the next-to-last row, #366) |
| 3.3 | The clean-tree check's exact command (replaced by errata 4), and what a dirty tree means before and after point 0 (the same attempt restarts; the watcher reports "start condition failed") |
| 3.4 | A kill switch with `operator:RL<n>` writes its alert with code `RL<n>` |
| 4.1, 5.3 | The `restart` alert's `positionUsd` is the position rebuilt from the whole ledger; the OF3 subset is used only in the OF3 and E4 comparison. A stop snapshot's `pointMs` is the open time of the stop bar |
| 5.3, 3.2 | Confirmed as written: the reader's row-limit option is `maxRows`, and the stop-bar rule rounds the trip time up to the next whole minute |
| 3.1, 6 | Added by #366: a kill-switch file found at a start, with a ledger present, writes only `stopped` before point 0 and runs the full section 3.2 stop procedure at or after point 0. A ledger that already holds `stopped` gets no write. This replaces the older "writes `stopped`, then exit 0" wording for the at-or-after-point-0 case in sections 3.1 and 6 and in the first row above. The runner that does this is not built yet (section 9, item 4) |
| 4.1 | Added by #366: E4 makes two checks per restart alert. It compares the OF3-rule position with the last snapshot's `positionUsd` (E4's own rule: a restart snapshot is skipped when choosing the last snapshot; OF3 in the runner uses the newest snapshot of any reason), and it compares the alert's `positionUsd` with the whole-ledger position; either failing is an exception; the older count check (restart snapshots against restart alerts) stays, and it is per ledger, not per restart alert. The E4 row's "On" column names the records E4 reads: `paperFill`, `snapshot` and `alert` |

**Errata 3 of 2026-12-05 (#368).** Made, like the others, before the freeze block is filled and before point 0. It records
the coordinator's rulings of 2026-12-05 on the post-test read, as the evaluation command was built (PRs #354 and #362).
It adds no criterion, moves no threshold and changes no number of sections 1.1, 1.5 or 4. The freeze block stays
unfilled.

| Where | What errata 3 records |
|---|---|
| 4.3 | C runs through the backtest's `replay`, not "as a trial": the evaluation adds no trial and writes nothing into `eval/trials/` |
| 4.3 | The read range ends 1 minute after E, because the closing fill needs the bar starting at E |
| 4.3, 1.5 | Funding for the bar starting at E is not charged, in B and C alike |
| 4.3 | A spent read is terminal: a second read needs a new approval id, a new ledger and an owner decision |
| 4.3 | `--reproduce` exits 0 on REPRODUCED and 1 on a mismatch, printing the count and the first differing row |
| 4.3 | The post-test read uses `withForwardRead` in the holdout guard: one logged `forward` call, then a grant for exactly its range, inside which the loaders' `research` reads are allowed and nothing else is. No scratch holdout config is used |

**Errata 4 of 2026-12-05 (#370).** The final cleanup before the freeze, made, like the others, before the freeze block is
filled and before point 0. It records two further coordinator rulings of 2026-12-05 and the residuals that reviewers
left on PRs #367 and #369. It adds no criterion, moves no threshold and changes no number of sections 1.1, 1.5 or 4.
The freeze block stays unfilled.

| Where | What errata 4 records |
|---|---|
| 1.4, 1.5 | The final decision try runs at 08:01:50, or when the request already open ends, whichever is later. Only the 08:01:45 try can be open then, and it ends by 08:01:55 at the latest, so the final try starts between 08:01:50 and 08:01:55, before the 08:02:00 deadline; a response that completes after 08:02:00 is not held at 08:02:00, so the runner decides on what is held then, by the rule of the decision-read row (no decision and `read-failed` if the 07:59 close is not held; a decision on the rows then held if the 07:59 close is held and the row stamped 08:00 is not), and the late row is logged as `late-row`. There is never more than one request in flight. This replaces "one final try at exactly 08:01:50, and it starts regardless of an open try" |
| 3.3, 6 | The clean-tree check is the exact `ExecStartPre=` form merged in PR #359, quoted in section 3.3 under the OF table. It fails the start on any output and also when git itself fails, and it prints an `ALERT`. It replaces errata 2's `test -z "$(git status --porcelain)"` in section 3.3 (OF4) and in the errata 2 row for section 3.3, because that form passes when git fails |
| 4.1 | The E4 row says why E4 skips restart snapshots (a restart snapshot is the rebuild's own output) and that E4 is therefore stricter than the runner's OF3 on a ledger with more than one restart. The count check of restart snapshots against restart alerts is per ledger. A `restart` alert whose `seq` is not an integer is an E4 exception (`checkE4` in `src/forward/evaluate.js`) |
| 4.3 | The line that said `carry-evaluate.js` does not exist yet is corrected. The command reads the bars only inside the forward grant and refuses a range no open grant covers (`BARS_OUTSIDE_GRANT`). Its `--help` gains `LOG_LOCKED` and `READ_OPEN`, and says that `BAD_RANGE` is refused before anything is logged. The guard reads the freeze document from the working tree of the checkout it runs in |

**Errata 5 of 2026-12-05 (#375).** Made, like the others, before the freeze block is filled and before point 0. It
records the coordinator's rulings of 2026-12-05 on the operations text (section 6 and section 9, items 7 and 8), made
after the unit templates and the watcher were built (PRs #359, #372 and the watcher of #340). It adds no criterion,
moves no threshold and changes no number of sections 1.1, 1.5 or 4. The freeze block stays unfilled.

| Where | What errata 5 records |
|---|---|
| 6, 9 (item 8) | The watcher posts nowhere (decision on #340). The channel post, the alert helper and `LoadCredential=` are removed, and so is the credential that was "the only secret in the design": there is none. The watcher writes a status file and its `.alerts.json` dedup record, and once an hour appends the `ALERT` and `STATUS` lines to a journal archive file `<status file>.journal`. The merged watcher does not write that file yet; the doc follows the ruling |
| 9 (item 7) | `CapabilityBoundingSet=` is removed from the sandbox directives: it fails the start with exit status 218 in a user manager, and `NoNewPrivileges` leaves nothing to drop |
| 6 | The watcher stands down only when the ledger holds a `stopped` record and the position after the stop is 0 |
| 3.3 | Checked: no stale clean-tree form remains. The only `test -z "$(git status --porcelain)"` left is the withdrawn form that errata 4 and section 3.3 explain |
| 6 | The reboot check is static, and the host is not rebooted (it runs live services): the runner unit is enabled for `default.target`, the watcher timer for `timers.target`, `Linger=yes` is set, and no start condition, missing folder or verify error is found. It does not rule out the boot network race, which is an accepted risk. A real reboot during the test is covered by the watcher's first run after the boot |
| 6 | Package upgrades during the test are an accepted risk, watched through `inactive_reason`, with no root holds |

**Errata 6 of 2026-12-05 (#379), the final reconciliation.** Made, like the others, before the freeze block is filled
and before point 0, so no result of the test has been seen. It records what the code on master does after the last
fixes (PRs #378, #380, #382, #385, #386, #388, #392 and #393; built on master `50d4bea`), section by section, with the coordinator's
rulings of 2026-12-05 on #379. Where an earlier errata or a section says something else, this one is later and wins.
It adds no criterion, moves no threshold and changes no number of sections 1.1, 1.5 or 4: every edit to those
sections says what the built code does with a rule that is already frozen. The freeze block stays unfilled. Every file
and line cite it adds was resolved at the commit it was built on.

| Where | What errata 6 records |
|---|---|
| 1.4 | Ruling (a): no grid try starts a request after 08:01:45. The 60 s record limit is a configuration check, not a run-time rule |
| 1.5 | Ruling (a): the final try starts between 08:01:50 and 08:01:55, and on a slow host the decision is made at the final try on the same values, only `atMs` and `retries` differing. Ruling (e) (PR #380) and O8 (PR #386): the 08:02:00 cut-off holds for every bars call of a read. O7: the decision is made when the in-flight request returns, up to about 08:02:10. J1: a non-retriable error after the 07:59 close is held still decides at 08:02 on the held rows. O6: the late-row watch is in memory, is checked at the next successful daily read and is lost at a restart. The funding rate is 0 before the first row. J2: B's mark on a missed day or at P |
| 2 | J9: C is rebuilt from `run.js`'s fills through the paper-account module. J2: the mark on a day with no decision. The close the evaluation adds carries cause `end` in C and `stop` in B |
| 3.1 | Ruling B (PR #385): a `stopped` record with cause `end` and the position still open is closed at the open of the bar starting at P |
| 3.2 | J4: RL1 is counted per daily point. J5: a limit that holds at P stops the attempt with that limit's cause, and the end close is not booked. O2: a flat stop writes no stop snapshot. O5: a stop between a trade decision and its fill. The order and records of a stop as built. The PR #374 trio: OF3 at a restart beats a kill switch, a failed restart read exits 1 and writes nothing, OF2 is checked after every snapshot |
| 3.3 | J16: OF5's "unreachable for 48 hours" is not built; outages end as OF1 or OF6. Ruling (d): an unreadable HEAD or lockfile at a start exits 1. Ruling A and O3 (PR #386): the same at a daily check. Ruling (b): OF4 at a start, at or after point 0, writes an `alert` and `stopped` with no close, with its time from the host clock. O4: OF4 at a first start with no ledger writes nothing |
| 3.4 | J3: a stop whose stop bar could not be read is closed at the trip bar, not at the `stopped` record's time (PR #385). J6: a restart snapshot never dates a close. J7: the dead-runner row as built, both halves. Ruling B. O1: while "stop pending" shows, the operator waits up to about 30 minutes and does not stop the unit |
| 4.1 | J15: F1(a) is an exact comparison. J10: F4 values funding per bar at that bar's own open. J11: E3 compares the daily, end and stop snapshots. J12: E3 flags a non-missed day that has no snapshot. J13: E2 checks the bar of an `end` fill. J14: E2's extra exceptions. (PR #385) |
| 4.3 | J8: `--kill-switch <file>` in the command and the contract. How `E` is found for each way an attempt ends. What the command does with a broken chain and with a closing fill that is not in the ledger |
| 5.3 | O9: the `ALERT` lines that carry text, and the two lines of one OF4 trip (PR #386). O15: marks and peaks of stop, end and restart snapshots. "One decision per daily point" is not true on missed days or at P. Refreshed line cites of the reader and the guard. The cosmetic items recorded as built |
| 6 | O13: the lockfile hash and the kill-switch path in the start checks. Ruling (c): a day already recorded as `read-failed` stays missed after a restart. O14: no `restart` snapshot or alert before point 0 or before the first snapshot. The watcher as built (PR #378 and PR #386, O11): `journal-archive.log`, the journald cursor, the cap and the GAP line; errata 5's name `<status file>.journal` and its remark that the merged watcher does not write the file yet are replaced. The rehearsal check, written as it can now pass |
| 9 | Item 7, O12: `SystemCallFilter=@system-service`, `SystemCallArchitectures=native`, and the watcher's `Type=oneshot` and `TimeoutStartSec=120`. Item 8: the archive file name and the fourth variable of the watcher's drop-in |
| 10 | O10: a line inside the block that contains `<!--` or `-->`, or that starts with a code fence, invalidates the block. The three refusal codes |
| 3.2, 3.4, 4.1 | Delta of 2026-12-05 (PR #388, issue #387): the trip alert's `atMs` is the runner's stop-bar trip time, so the stop bar is that `atMs` rounded up to the next whole minute and E2 is exact. No minute-boundary limitation exists |
| 3.1 | Delta, item 1 (PR #393): the point-0 OF5 ledger check runs only while no `daily` snapshot of point 0 exists |
| 3.2 | Delta, items 2 and 3, as built: RL1 is judged only at a decision or an end snapshot and no limit is checked after the stop snapshot; the kill-switch file is polled only while the runner waits |
| 3.3 | Delta, items 6 to 9, as built: OF1 counts points with a `read-failed` alert and no decision; OF4 at a start with a config that cannot be parsed exits 0 and writes no `stopped`; the refusal reasons print the value uncut; item 8 (PR #393): a ledger error on the `clock-skew` alert stops as OF2 (exit 0), a filesystem failure exits 1 |
| 3.4, 4.3 | Delta, items 4 and 5: an owner kill-switch stop maps to RL1 only after two consecutive points over the limit (PR #393); `operator:RL3`, `operator:RL6` and any other number are owner lines in the evaluation too (PR #392). One limitation is stated in section 3.4: RL1 at a restart between a daily snapshot and its decision |
| 3.4, 4.1 | Delta, #396 (PR #397): a restart between a point's `daily` snapshot and its decision leaves two `daily` snapshots for that point (pinned by PR #395). The evaluation takes the last one per point; E3 also requires an earlier one to agree with it; the dead-runner RL1 inference counts two distinct daily points, not two snapshot lines |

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
| Signal | mean hourly `interest_1h` over the last 7 days (rows with `t - 7 days < time_ms <= t`), times 24 x 365; a day with under 90% of the 168 hours known is skipped and the position kept | `lookbackDays` 7, `annualisationDays` 365, `minCoverage` 0.9 (`src/strategies/carry.js:41-49`, `:122-137`) |
| State | flat goes short above 0.05 (5% a year); short stays short above 0, else goes flat; never long | `entryThresholdAnnualised` 0.05, `exitThresholdAnnualised` 0 (`carry.js:140-143`) |
| Size | short `1 x equity x price` USD (equity in BTC, price the daily close), rounded down to whole 10 USD contracts | `weight` 1 (`src/strategies/tsmom.js:146-153`) |
| Rebalance | trade only on a change of state, or when target and position differ by more than 10% of one equity's worth | `rebalanceBand` 0.1 (`tsmom.js:156-158`, `:164-175`) |
| Order | one market order for the difference | benchmark-carry.md, "The rule", item 5 (`carry.js:206-211`) |
| Costs in the backtest | taker 0.035%, maker 0.015%, 2 ticks of slippage per market order, funding from history | config `broker` (`g2-carry.run.json:13-20`) |
| Starting equity | 1 BTC | config `startingEquityBTC` (`g2-carry.run.json:21`) |

Nothing in this table may change during the test (section 5).

### 1.2 Background: why the test network cannot judge carry

This is the reason PR #335 gave and the owner's decision rests on. It is kept as background, not as a plan.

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

The paper test uses the main market's column, which equals the frozen config. **Funding on the test network is not the
same series.** Hourly funding of BTC-PERPETUAL from `public/get_funding_rate_history`, 2025-12-10 08:00 to 2026-12-05
06:00 UTC (evidence.json, `funding`):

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
([verdict](../reports/2026-12-05-go-no-go-verdict.md), "Carry on the holdout year"). An account on the test network
would mostly measure the test network's funding, so the test runs on the main market's public data.

### 1.3 What a paper test can and cannot test

- **Can:** that the runner makes the frozen rule's decision every day on live public data and under the fixed timings;
  that the rule's income net of the frozen costs is at least 0 on data that did not exist when this was written; that
  the paper account follows from the logged decisions and the public data alone.
- **Cannot:** real main-market fills, queue position, rejections and outages, and margin behaviour. These need real
  money, which is outside this stage. A test-network order check comes only after a pass, before any live decision,
  and is out of scope here.

Under the owner's decision this is option 4 of PR #335's table (no orders; forward economics from main-market data
only), with the paper fill, fee and funding rules fixed below instead of left open.

### 1.4 Each day, in order

| Step | Action | Rule |
|---|---|---|
| Clock | Each day at 08:00:00 UTC by the exchange's clock (`public/get_time`). The runner checks this on every try of the decision read; a try at which the host clock differs from it by more than 5 s counts as a failed try (section 1.5) | The engine's clock-jump halt (#168) does not cover this runner |
| Reads | From 08:00:05, on a 10 s grid (08:00:05, 08:00:15, and so on), plus one final try at 08:01:50 (or, when a request is still open then, as soon as it ends: errata 4; no grid try starts a request after 08:01:45, errata 6), read from the main market's public endpoints: server time, the hourly funding rows for the last 7 days and for every hour not yet accrued, and every 1-minute bar from `fundingThroughMs` (the first bar not yet charged, section 5.3) up to the last bar that starts before 08:00:00. That is at least the 24 hours before 08:00, and more after a missed day or a restart | Section 1.5, "Reads and retries" |
| Account | Advance the paper account to 08:00 (fees and fills already booked, funding accrued by section 1.5, "Funding"), take the daily snapshot | Section 5.3 |
| Decide | The frozen functions `signal`, `direction` (carry.js), `targetPosition`, `oneTimesEquity`, `rebalanceDecision` (tsmom.js), unchanged and imported, not copied | `CarryStrategy` itself refuses live connectors and stays as it is |
| Log | One `decision` record, appended within 60 seconds of the decision and so by 08:03:00 (a check on the configuration's numbers; the runner does not enforce it while it runs, errata 6) | Section 5.3 |
| Fill | If the decision is a trade, one paper fill at the 08:00 bar's open (section 1.5). The fill is read from 08:01:10, or from the decision if that is later, and may be recorded as late as 08:30:00 | One fill a day at most, whole |
| Never | A long position; a second paper fill in a day except the stop and end closes of sections 3.1 to 3.4; any host but exactly `www.deribit.com`; any `private/` method | |

### 1.5 The paper fill, fee and funding rules (fixed)

These rules reproduce the frozen backtest's model for carry (sources below), so the paper account and C differ only
where section 1.5 says a live read differs. They are fixed for the paper mode of the owner's decision of 2026-12-05 (approval id `ruling-279-2026-12-05`), and no one may
change them during an attempt. Every rule carries the frozen code that it copies. "Bar" means a 1-minute bar of
BTC-PERPETUAL on the main market, named by its start time, as `public/get_tradingview_chart_data` with resolution 1
names it. The code cited is at `05736f0` and `3f2bc94`, byte for byte for `carry.js` and `tsmom.js`; `simbroker.js`,
`historicalconnector.js` and `fundinghistory.js` are cited at the commit of this amendment, and the reproduction check
of section 5.1 confirms that they still give the committed G2 fills.

**Decision price and equity.** The decision at 08:00:00 uses the **close of the bar starting 07:59:00** as `price`. This
is the backtest's price: the connector's price is the last completed bar's close and its clock moves to the bar's end
(`src/backtest/historicalconnector.js:254-263`, `:394-397`). If no bar starts 07:59:00 at the deadline, the read failed
(below), and the day is missed. The backtest would use the last bar it has, however old. That cannot be reproduced
without a rule for when a bar is absent, which the decision read cannot confirm (it never asks for the 08:00 bar). So the difference is accepted: such a day is
a missed day (OF1), which F1 (b) allows.
`equity` is in BTC and equals the balance plus the unrealised profit at that price. The balance is deposits plus
realised profit minus fees plus funding (`src/backtest/simbroker.js:570-573`). The unrealised profit is
`size x (1 / averagePrice - 1 / price)` for the signed USD position (`historicalconnector.js:423-429`).

**Marks on a missed day and at P (errata 6, J2).** A missed day has no decision and the runner writes no snapshot for
it; the next daily snapshot charges its funding and marks at that day's 07:59 close. The evaluation's rebuild of B
marks every daily point, a missed day and P included, at the close of the bar that starts one minute before the point,
or, when that bar is absent, at the close of the latest earlier bar within 24 hours (`src/forward/paperaccount.js:246-253`);
when none exists it throws, and the result is "Incomplete". The runner's end snapshot marks at the 07:59 close, or,
when the decision read of P fails and the runner falls back to its later end read, at the latest bar before P within
24 hours, tried every 10 s until 08:29:50 on the day of P (`scripts/forward/carry-paper-loop.js:656-683`).

**Fill price.** A trade decided at 08:00:00 fills at the **open of the bar starting 08:00:00**, minus 2 ticks for a sell
and plus 2 ticks for a buy. The tick is 0.5 USD, so the slippage is 1.0 USD (`simbroker.js:743`, `:753`; tick
`historicalconnector.js:43`; `slippageTicks` 2, `g2-carry.run.json:15`). The fill is recorded at the bar's start time
(`simbroker.js:860-861`). It is never the 07:59 close and never a price read before the bar exists: the backtest places
the order at the clock 08:00 and fills it on the first bar that starts after the last processed bar, the 07:59 bar
(`simbroker.js:407`, `:519`). The fill is booked at that open **even though the decision is recorded up to three minutes
later, and the fill itself is read up to 30 minutes later**. A live order sent at decision time would get a later
price. This copies the backtest, which fills at the next bar's open and does not model decision latency, and it is
reported (section 2: the lag of every fill). If no bar starts 08:00:00, the first later bar is used, as the backtest
does, and the record says so. The open is a **different number** from the 07:59 close, so the reader must return a bar's open, not
only its close (section 5.3, "The data reader").

**Fee.** `0.00035 x amountUsd / fillPrice`, in BTC, unrounded: the taker fee, on the USD amount divided by the fill
price (`simbroker.js:928-937`; `takerFee` 0.00035, `g2-carry.run.json:19`; [backtest-simbroker.md](../backtest-simbroker.md),
"Account"). Check against the committed fill: the first entry, a sell of 10,120 USD at 10,124 USD
(`docs/reports/2026-12-05-go-no-go-results/outputs/runs/gng-g2-carry-a1/fills.json`, first record), has fee
`0.00035 x 10120 / 10124 = 0.000349861714737...`, which is the file's `fee`. The maker fee is never used: every paper
fill is a market fill. The fee rate comes from the frozen config, not from the exchange's current fee fields.

**Position and realised profit.** A fill changes the position as the frozen broker does: adding to a position sets
the average price to the USD-weighted harmonic mean, and closing part of it realises
`closedUsd x (1 / entry - 1 / exit)` for a long and the negative for a short (`simbroker.js:920-922`, `:943-968`). A fill
is whole: there is no partial fill and no volume limit ([backtest-simbroker.md](../backtest-simbroker.md), "Fills").

**Rounding and contract size.** The target position is `floor(equity x price x weight / 10 + 1e-9) x 10` USD, so a
whole number of 10 USD contracts, rounded down, with the sign of the direction (`tsmom.js:146-153`). Amounts, positions
and targets are therefore multiples of 10 USD. Fill prices are the bar's open plus or minus 1.0 USD. Fees, funding and
equity are not rounded: the ledger stores them as full-precision JSON numbers, as the backtest does.

**Funding.** Funding is charged for every bar that exists, on the position held at that bar's open, valued at that
bar's open (`simbroker.js:1019-1037`):

`received_btc = -sign(size) x rate_8h x (|size_usd| / open) x (60,000 ms / 8 h)`

where `rate_8h = 8 x interest_1h` of the hourly row for the hour that contains the bar (`fundinghistory.js:6-14`, `:78-83`: a
row stamped `T` covers the hour `[T - 1 h, T)`, and the broker uses the last series entry at or before the bar's start,
`simbroker.js:996-1016`). So the received amount for a bar is `-sign(size) x interest_1h x |size_usd| / (60 x open)`. A positive rate
means longs pay shorts. Three points settle the cases the backtest settles by construction:

- *Order within the bar.* The position used for a bar is the one held **before** that bar's fills, because the
  backtest applies funding before it runs the fills (`simbroker.js:514`, `:523`). A fill at the 08:00 bar is charged
  funding from the 08:01 bar on.
- *A bar that does not exist* gets no funding and no fill, as in the backtest, which runs only on bars that exist.
- *An hour with no row* is charged at the last earlier row's rate, as the broker does (`simbroker.js:1011-1015`), but
  only once a later row exists, so the hour can no longer be filled in by the exchange; until then it is pending and
  not accrued. Pending hours are listed in each snapshot (`pendingFundingHours`). A decision's equity includes only
  accrued hours.
- *Before the first row.* An hour with no earlier row at all is charged at the rate 0, again only once a later row
  exists (`src/forward/paperaccount.js:158`; errata 6).

**The paper account is a pure function of the ledger and the public data.** One module computes the account (fills,
fees, funding, equity) from the ledger's fills and the data the reader returns. The runner uses it to advance the
account, and the evaluation uses it to rebuild B (section 2). It is owned by the data build (section 9, item 3), so there is
one implementation of this section.

**Reads and retries (the failure rule, with no discretion).** Every public read is tried at most once every 10 seconds
from its first try until its deadline, with one exception named below, and every time below is by the exchange's clock. The decision read's tries are
on a 10 s grid from 08:00:05 (08:00:05, 08:00:15, ... 08:01:45), plus **one final try**, which is off the grid and is
the one exception to the 10 s spacing. The final try runs at 08:01:50, or when the request already open ends,
whichever is later (errata 4). Only the 08:01:45 try can still be open at 08:01:50, and it ends at the latest at
08:01:55, by its own 10 s timeout; so the final try starts between 08:01:50 and 08:01:55, before the 08:02:00
deadline. The deadline binds what is held, not only when a try starts: a response that completes after 08:02:00 is not held at 08:02:00, so the runner decides on what is held then, by the rule of the decision-read row (no decision and `read-failed` if the 07:59 close is not held; a decision on the rows then held if the 07:59 close is held and the row stamped 08:00 is not), and the late row is logged as `late-row`. There is
never more than one request in flight: the final try waits for an open request and never runs beside it. The reader makes no
retries of its own (section 5.3); every try is the runner's. On the **decision read**, a non-retriable error (a
`PublicReadError` with `retriable` false, such as `bad-shape`, section 5.3) ends that read's tries at once: no decision
is made, the runner writes an `alert` record with code `read-failed`, the position is kept, and the day counts as
missed (OF1). The fill read and the restart read keep their own rules: the fill-read row below, and the 300 s deadline
of section 6.

| Read | First try | Deadline | Rule and failure |
|---|---|---|---|
| Server time, the funding rows and the 07:59 close, for the decision | 08:00:05 | 08:02:00 (the final try starts at 08:01:50, or when the request already open ends, whichever is later, and so no later than 08:01:55; never more than one request in flight; a response that completes after 08:02:00 is not held at 08:02:00, so the runner decides on what is held then, by the rule of the decision-read row (no decision and `read-failed` if the 07:59 close is not held; a decision on the rows then held if the 07:59 close is held and the row stamped 08:00 is not), and the late row is logged as `late-row`) | The runner decides at the **first read at which the row stamped 08:00 and the 07:59 close are both held**. If the 07:59 close is not held at 08:02:00, **no decision is made**: the runner writes an `alert` record with code `read-failed`, the day counts as missed (OF1), and the position is kept as for a skipped day. It never decides on a guess or a stale value. If the 07:59 close is held and the row stamped 08:00 is not, the runner decides at 08:02:00 on the rows then held, and the record names them. A row that arrives later is logged as `late-row` and never changes the decision |
| The bar that starts 08:00:00, for the fill | 08:01:10 | 08:30:00 (the last try starts at 08:29:50) | If the bar cannot be read by 08:30:00 the paper fill is not recorded: the runner writes an `alert` (`read-failed`) and the attempt stops as OF6. A later read of the same bar would not be a guess, but a missing fill cannot be left open: the account would be in the wrong state at the next decision. After a restart the runner completes a trade decision of the same day that has no fill, by the same read, until 08:30:00 |

**As built (errata 6).** Rulings (a) and (e) and the gaps J1 and O6 to O8 give the decision read these exact rules
(`scripts/forward/carry-paper-loop.js:353-442`):

- *Gate.* A grid try starts no request after 08:01:45 (`:366`, `:392`); a try woken after that makes none. The final
  try starts at 08:01:50, or as soon as the request already open returns, which is by 08:01:55 at the latest, and its
  requests may start up to 08:02:00. The check is made before the funding request and before **every** bars call (O8),
  so a bars read that needs several calls, as after a multi-day gap, starts no call after the limit, and a refused call
  makes the whole read unusable (`:327-332`, `:403-412`). On a slow host the decision is made at the final try on the
  same values, and only the record's `atMs` and `retries` differ (ruling a).
- *Cut-off.* A response that completes after 08:02:00 is not held: only the completion time of the last call of a read
  is tested, and the rows and bars held from earlier tries stay held (`:412`; ruling e).
- *When the decision is made* (O7). With the 07:59 close and the row stamped 08:00 both held, at once. With the close
  held and the row not, when the final try returns: at 08:02:00, or, when a request is still in flight at 08:02:00, when
  it returns, up to about 08:02:10 because of its 10 s timeout (`:437-441`). The record's `atMs` is the time it is
  appended and can be later still on a slow host.
- *A non-retriable error* (J1) ends the tries at once (`:421-430`). With no 07:59 close held there is no decision and
  the day is missed (`read-failed`, OF1), as stated above. With the 07:59 close already held by an earlier try, it is
  not a missed day: the runner waits for 08:02:00 and decides on the rows then held, as the decision-read row says.
- *The late-row watch* (O6) is in the runner's memory. A day whose decision lacked the row stamped 08:00 is watched; at
  the next daily point whose decision read succeeds, a `late-row` alert is written for each watched day whose row is now
  among the rows read (`:583-588`, `:610-612`). It is not checked on the same day, on a missed day or at P, and a
  restart empties it, so no `late-row` alert follows. The alert therefore comes about 24 hours after the decision, and
  it never changes the decision.

The decision is recorded within 60 seconds of the read that made it, and so by 08:03:00, which is the end of the E1
window. The first try is at 08:00:05, not 08:00:00, so that the 07:59 bar is final. A **fill** bar is absent, and the next bar
is used, only when a bar that starts after it is returned and it is not; an empty reply is never taken as absence.

## 2. The judged series

Every series is a whole-account equity, in BTC and in USD, at every daily point (08:00 UTC) from the first decision to
the last point of section 3, flat days included. It counts every fill, every fee, every slippage and every hour of
funding. A day's point is valued in USD at the 07:59 close used for that day's decision; on a day with no decision, and at P, the mark follows section 1.5, "Marks on a missed day and at P".

| Series | What it is | Built from | Role |
|---|---|---|---|
| **A. (removed)** | Was the test-network account | | Removed with the test network (amendment record) |
| **B. Paper account (decides)** | The paper account the logged decisions give, at main-market prices, funding and the frozen fees | Starts at 1 BTC at point 0. The evaluation rebuilds it with the paper-account module from the ledger's `paperFill` records (side, amount and the bar they were filled on) and the final public data: fill prices, fees and funding are recomputed by section 1.5, not read from the ledger. The runner's own `snapshot` records are compared with the rebuild by E3 | Decides F2 to F5 |
| **C. Expected (frozen backtest)** | What the frozen backtest says the same weeks should give | `scripts/backtest/run.js` with `g2-carry.run.json`, changed only in `family`, `purpose`, `from` and `to` (the window), on main-market data. `startingEquityBTC` stays 1. The evaluation takes the fills of `run.js`'s replay and rebuilds the account from them with the paper-account module, as for B (errata 6, J9) | The comparison for F1 to F3 |

B and C are built by the same fill, fee and funding rules (section 1.5). So B minus C measures only what live operation
changed: a decision made on rows or bars that differ from the final data, a late funding row, a missed day, and the
contract rounding of each account's own path. A resize is left to each account's own band, as before.

**Reported beside them, deciding nothing:**

- the hedged-day series of [preregistration.md](preregistration.md), section 4C (USD return when short at both ends of
  the day, else 0), for B and for C;
- B and C split by state (days ending short, flat), funding and fees in BTC and USD, every paper fill with its time,
  price and slippage in ticks;
- the runner's own running account (its snapshots) against the rebuild, point by point;
- for every paper fill, the lag between the decision record's `atMs` and the fill bar's start, with its median and
  maximum (the paper fill ignores that lag, section 1.5).

C is built from the fills of `run.js` (errata 6, J9): the evaluation books each fill's side, amount and bar through the
paper-account module, so B and C take their fill prices, fees and funding from one implementation (section 1.5), and
`run.js`'s own account figures are not used; C's decisions feed F1 (b). The evaluation adds one fill that `run.js`
does not make: it closes C's open position at P, or at a stop, as sections 3.1 and 3.4 say. That close carries cause
`end` in C; the close the evaluation adds to B, at P or at a stop, carries cause `stop`.

## 3. Duration and stopping

### 3.1 Length, fixed now

- **Start, fixed by the calendar:** point 0 is the first 08:00 UTC decision at least 24 hours after the freeze PR
  (section 10) merges, and never before 2026-12-09 08:00 UTC, so that the signal's 8-day warm-up starts after the
  spent holdout (section 4.3). After the merge the operator sets it in the unit as `CARRY_FWD_POINT0` (an ISO UTC
  time, outside the config hash like the two values of section 5.1). The runner refuses to start without it, or unless
  it is exactly 08:00:00 UTC and not before 2026-12-09T08:00:00Z. It writes it as the first line of the
  attempt's ledger (the POINT0 line, section 5.3) at its first start; on every restart it refuses to run if the value
  differs from that line. **Before point 0 the runner writes no record except that line**: no snapshot, no decision and
  no alert, restarts included. The one exception is a stop: a kill switch found before point 0 writes the `stopped`
  record after the POINT0 line (section 3.3 gives the same exception for OF4 and OF5). A kill-switch file that
  already exists at a start makes the runner exit 0 as section 6 says. If no ledger exists yet, it writes nothing:
  it prints an `ALERT` line and exits 0, and no ledger is created. If a ledger already holds a `stopped` record, it
  writes nothing and exits 0 (section 6); the next sentence is for a ledger that holds none. A kill-switch file found at a
  start, with a ledger present: before point 0, only `stopped` is written after the POINT0 line (its cause mapped
  through section 3.4; no position can exist yet); at or after point 0, the full section 3.2 stop procedure runs:
  ALERT, the paper close at the stop bar if a position is open, the stop snapshot, then `stopped` with the cause
  mapped through section 3.4. With no ledger, nothing is written (errata 2). In that procedure the `ALERT` is the
  section 3.2 one (an `ALERT` line always, an `alert` record only for a cause that is not `owner`), and a stop at a start
  writes no `restart` alert and no restart snapshot. At point 0 it checks that the paper account is at its
  fixed start (the ledger holds only its POINT0 line, no position, equity exactly 1 BTC) and refuses to decide, as
  OF5, if not. The ledger half of that check runs before the first point-0 try (08:00:05) and at any restart inside point 0's window,
  **only while the ledger holds no `daily` snapshot of point 0**: a restart after that snapshot does not repeat it, and a
  restart before it repeats it and counts the `clock-skew` alerts of point 0's own tries as its own (errata 6, item 1;
  PR #393; `scripts/forward/carry-paper-loop.js:559-570`); the account half (no
  position, equity exactly 1 BTC) runs **after the read**, once the decision's rows and bar are held. The runner must be running
  for point 0. If it is not, that day counts as missed (OF1), and point 0 does not move; a second miss stops the
  attempt (OF1). The freeze block records the main market's 7-day signal and the rule's state (flat or short) when the
  block is written, and the result reports the time from the freeze PR's opening to its merge, so any choice of start
  date is visible.
- **End:** the first daily point P at which both of these hold: P is at least 56 days after point 0, and a round trip
  is complete strictly before P (an entry fill, flat to short, and a later exit fill, short to flat, both by the
  runner inside the window). If no such P comes first, the end is point 0 plus 182 days. At P the runner takes the
  snapshot and makes no decision. If the paper account is short, it closes the position with one paper fill, cause
  `end`, at the open of the bar starting at P, worsened by 2 ticks, at the taker fee (section 1.5), records it, and
  stops. In C the open position is closed notionally the same way, so F2 to F4 count its exit cost. Nothing after that
  close is part of the test. If the runner's `stopped` record has cause `end` and no closing fill while the position is
  still open (the read for the close failed), the evaluation closes the position at that same bar, the open of the bar
  starting at P, worsened and charged as above (errata 6, ruling B, PR #385).
- **No early stop for success.** Nobody, the owner included, ends the test early because it looks good.

**Why these numbers.** Carry trades rarely. Out of sample it made 20 entries in 66 months, and in the holdout year 2
([results](../reports/2026-12-05-go-no-go-results.md), section 2;
[verdict](../reports/2026-12-05-go-no-go-verdict.md)). A fixed four weeks would often hold no fill at all, and then
neither the runner nor the costs are exercised. A minimum number of round trips larger than 1 would usually need more
than a year. So the rule asks for one complete round trip, at least 8 weeks of whole-account days, and a cap.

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

The runner checks RL2 and RL4 after every decision and every snapshot, RL5 after every snapshot, and RL1 at a decision
or an end snapshot only (the last record of a daily point; errata 6, item 2). No limit is checked after the stop
snapshot, which ends the attempt. It polls the kill-switch file of section 3.4 every 5 minutes while the runner waits
(errata 6, item 3: not during an open request, and not during the wait for the stop bar); that file is a stop, not a limit. A limit that trips stops the test. **Every stop of the runner's own, a risk limit, an operational failure or the kill
switch, goes the same way:** the runner closes the paper position with one paper fill, cause `stop`, at the open of the
first bar that starts at or after the trip time, the time rounded up to the next whole minute (the one stop-bar rule,
also used by section 3.4; a trip at 08:05:00.000 uses the bar starting 08:05, a trip at 08:05:00.001 the bar starting
08:06), worsened by 2 ticks, at the taker fee (section 1.5), writes one `ALERT`
line, an `alert` record and the `stopped` record with its `cause` (section 3.4), and exits. An **owner** stop writes an
`ALERT` line only, with no `alert` record (the `alert` codes name no owner stop), and its `stopped` record carries the
cause `owner`. A stop whose cause is a limit or a failure (including a kill-switch stop that takes one, section 3.4)
writes the `alert` record with that code. A stop that trips **during the restart check** writes no close: the `stopped` record keeps the last
`positionAfter` in `positionUsd` with a null `closeFillSeq`, and the evaluation closes the position notionally as
section 3.4 says. If the runner cannot read
that bar within 30 minutes of the trip, it writes the `stopped` record with a null `closeFillSeq` and the open
position in `positionUsd`, and the evaluation closes the position as section 3.4 says. The verdict is "Stopped by a
risk limit" (section 7).

**As built (errata 6).**

- *Order and records of a stop* (`scripts/forward/carry-paper-limits.js:388-441`). The `ALERT` line and, unless the
  cause is `owner`, the `alert` record; then, when the account is known and a position is open, one line
  `ALERT | carry-fwd | stop pending | waiting for the stop bar (cause <cause>) | do not stop the unit`; then the read of
  the stop bar, tried every 10 s until 29 min 50 s after the trip; then the paper close, the stop snapshot (its `pointMs`
  and `markBarMs` are the stop bar's start, its mark that bar's close) and `stopped`. The sentence above lists the parts
  of a stop, not their order; section 3.1 gives the order. If a later bar than the nominal stop bar is used, an `alert`
  with code `missing-bar` is written before the fill. If no bar can be read, an `alert` with code `read-failed` is written
  and `stopped` follows with the open position and a null `closeFillSeq`. The kill-switch file is not polled during the
  wait for the stop bar.
- *RL1 is counted per daily point* (J4), not per check. A day's `daily` snapshot and its `decision` are one point, and
  the decision's line (the position the decision leaves) replaces the snapshot's. `restart` and `stop` snapshots are not
  points: they neither advance nor reset the count. RL1 is judged only at a decision or an end snapshot (item 2), and
  trips on two points in a row (`carry-paper-limits.js:170-211`, `:248`).
- *Where the kill-switch file is polled* (item 3). Only while the runner waits (`waitUntil`, every `killSwitchCheckMs`), at a start, and
  after a restart rebuild. An open request is not interrupted and the wait for the stop bar does not poll, so a file created then is
  seen at the next wait (`scripts/forward/carry-paper-loop.js:304-321`).
- *The stop's trip time is the stop bar's time* (PR #388, issue #387). The stop takes its trip time once, as a whole
  millisecond, before it writes anything, and uses that one value both to pick the stop bar and as the `atMs` of the trip
  `alert` record (`scripts/forward/carry-paper-limits.js:391`, `:408`, `:420`; `scripts/forward/carry-paper-loop.js:236-242`,
  `:273-276`). The stop bar is therefore that `atMs` rounded up to the next whole minute, as the one stop-bar rule says,
  and the evaluation finds the same bar (section 3.4; E2, section 4.1).
- *A limit that holds at P* (J5). The end snapshot is limit-checked like any other. A limit that holds at P stops the
  attempt with that limit's cause (`RL<n>` or `OF2`), not `end`: the end close is not booked, the stop procedure above
  runs, and the verdict is "Stopped by a risk limit" (or "Incomplete" for OF2), not a judgment on the criteria
  (`scripts/forward/carry-paper-loop.js:718-725`).
- *A flat stop* (O2) writes no stop-bar read and no stop snapshot: the `alert` record (unless `owner`) and then
  `stopped` with `positionUsd` 0 and a null `closeFillSeq` (`carry-paper-limits.js:413-439`).
- *A stop between a trade decision and its fill* (O5), by a limit that trips on the decision, a kill-switch poll during
  the fill wait, or a failed fill read (OF6), leaves a `decision` with action `trade` and no `paperFill` in the ledger.
  The stop closes the position the account held before that decision, which may be flat, and then there is no close. A
  start after `stopped` exits at once, so the fill completion of section 6 never runs for it. The verdict follows the
  stop's cause (section 7) before E2 is read.
- *At a restart* (the PR #374 trio). (1) OF3 beats a kill-switch file: on a restart that has a snapshot the start's poll
  is made only after the rebuild has passed OF3. If OF3 fails, the stop is an OF3 stop with no close and the file is
  not read. If it passes and the file exists, the stop closes the rebuilt position and writes no `restart` snapshot and
  no `restart` alert (`carry-paper-loop.js:797-812`). (2) A restart read that does not complete, or data that cannot
  rebuild the account, exits 1, writes nothing and prints one `ALERT` line; the unit starts the runner again and the
  kill-switch file is left to that start (`:845-848`). A file found between the tries of that read stops with no close,
  as above (`:762-766`). (3) OF2 is checked after every `daily`, `end` and `restart` snapshot, after RL1 to RL5; it is
  not checked after the stop snapshot, which ends the attempt (`carry-paper-limits.js:361-368`).

| # | Limit | Trips when | Why |
|---|---|---|---|
| RL1 | Over-hedge | the paper short exceeds 1.10 x equity x mark price, on two daily points in a row (errata 6, J4). At a decision the check is on the position the decision leaves (the position after its fill, from the decision's `positionBefore` and its order), not the position before it | The rule never shorts more than one equity's worth plus the 10% band. More is a short BTC bet |
| RL2 | Wrong side | any long paper position on BTC-PERPETUAL | The rule never goes long |
| RL3 | *Removed (paper mode)* | | It read an exchange's maintenance margin, and a paper account has none. RL1 bounds the position |
| RL4 | Runaway fills | more than 1 paper fill on one day, or more traded in a day than the decision's amount plus 10 USD. The stop and end closes are exempt. A stray rebalance fill over 10 USD (one with no `trade` decision at its point) trips RL4, and **RL4 wins over OF2** for it: the cause is `RL4` | One decision is one fill. A loop is a bug. The old limit of 2 orders allowed a partly filled order to be completed, and a paper fill is whole |
| RL5 | Drawdown | the paper account's whole-account drawdown of the daily equity above 35% in USD or in BTC. On a restart snapshot and a stop snapshot the check reads the drawdown fields of the last daily snapshot, not a figure recomputed from that snapshot's own equity (peaks update only on daily and end snapshots) | Five points beyond the F5 threshold. Past this, F5 almost surely fails. PR #335 set the margin because the test-network account's funding differed from B's; that difference is gone with series A, and the 35% is kept unchanged |
| RL6 | *Folded into section 3.4* | | The kill-switch file stops the test (section 3.4, the same switch as the engine, [risk-limits.md](../risk-limits.md), "The kill switch"). It is not an RL condition, so that its cause `owner` stays reachable. There is no risk state file |

### 3.3 Operational failures (an early stop, judged as incomplete)

| # | Failure | When |
|---|---|---|
| OF1 | Missed decisions | 2 daily decisions in total not recorded by 08:03 UTC (one is allowed and recorded; a missed day is never caught up later in the day) |
| OF2 | Ledger break | the ledger's hash chain does not verify, or a field outside a kind's allowlist is found, or a `paperFill` record (cause `rebalance`) has no `decision` record with action `trade` at its point (a stray fill over 10 USD is RL4 first, section 3.2). When it is found **at a start**, the runner writes one `ALERT` line and exits 0, writing no record; this holds for a real start, not for `--preflight`. The start checks only the chain and the allowlists; RL4 is checked after a decision or a snapshot (section 3.2) |
| OF3 | Reconcile failure | after a restart, the position rebuilt from the `paperFill` records recorded before the last `snapshot` (the newest snapshot of any reason, `restart` included, as the runner reads it; the fills with a `seq` below that snapshot's) differs from that snapshot's `positionUsd` by more than 10 USD |
| OF4 | Frozen state changed | the checkout's commit or the runner config's sha256, at start or at any daily check, differs from the forward frozen commit or the config hash in the freeze block; or the checkout has a modified or untracked file outside the state folder (the porcelain status of the checkout is not empty); or `package-lock.json`'s sha256 differs from the one in the runner config. The clean-tree check is made **at start only**, in the unit's `ExecStartPre=`, in the exact form quoted under this table (the form merged with the runner's unit template, PR #359; errata 4 replaces the earlier `test -z "$(git status --porcelain)"`, which passes when git itself fails): any output of `git status --porcelain` fails the start, and so does a failure of git itself, and either prints an `ALERT` line (the state folder is outside the checkout, section 5.3, so it never shows): no runner code runs, so no record is written, and no OF4 `stopped` record exists for it. Before point 0 the test has not started: the operator restores a clean tree and starts the same attempt, with no new attempt id. After point 0 the runner is simply down: the days it misses are handled by the missed-day and OF rules that already apply, and the operator restores a clean tree and restarts the same attempt. The watcher reports the reason as "start condition failed" (errata 2). The runner checks the commit and the config hash (which carries the lockfile's sha256) at every start and daily; a mismatch there is the runner's OF4 stop |
| OF5 | Start state or venue | at point 0 the paper account is not at its fixed start (the ledger holds more than its POINT0 line, a position, or equity other than exactly 1 BTC; sections 3.1 and 6). A long outage of the public API is not an OF5 condition (errata 6, J16): it ends the attempt as OF1 (two missed days) or OF6 (a trade's fill not read by 08:30), and a runner that cannot start is held by the unit's start limit and shown by the watcher |
| OF6 | Fill not read | a `decision` with action `trade` has no `paperFill` because the fill bar could not be read by 08:30 (section 1.5). A failed decision read is a missed day (OF1), as the backtest skips a day with missing data, and is not an OF6 |

The OF4 clean-tree command, exactly as in `scripts/forward/systemd/carry-fwd-paper.service` (`<CHECKOUT>` is the
forward frozen checkout; `$$` is systemd's escape for one `$`). It is the second of the unit's two `ExecStartPre=`
lines: the first, added by PR #372, refuses a checkout that is not a plain clone or that sets `core.fsmonitor`, and
runs before this one:

```text
ExecStartPre=/usr/bin/env sh -c 'out=$$(git --no-optional-locks -C <CHECKOUT> status --porcelain) || { echo "ALERT | carry-fwd | OF4 clean checkout: git status failed | restore the forward frozen checkout" >&2; exit 1; }; test -z "$$out" || { echo "ALERT | carry-fwd | OF4 clean checkout: the checkout has a modified or untracked file | restore the forward frozen checkout" >&2; exit 1; }'
```

The old form passed when git failed: `test -z "$(git status --porcelain)"` is true for an empty output, and a failed git
prints nothing. The form above keeps git's own exit status, so a git that cannot read the checkout fails the start.
`--no-optional-locks` keeps git from writing the index of the read-only checkout.

**OF4 as built (errata 6).** The runner compares three values: the checkout's HEAD commit, the config file's sha256 and
the sha256 of `package-lock.json` against `packageLockSha256` in the config (`scripts/forward/carry-paper.js:504-550`).

- *Unreadable at a start* (ruling d). An unreadable HEAD or `package-lock.json` is not an OF4 stop. The runner prints one
  `ALERT` line (`commit unreadable` or `package-lock unreadable`), writes nothing and exits 1, so the unit starts it
  again. OF4 is a stop only when a value is readable and differs.
- *Unreadable at a daily check* (ruling A, O3; PR #386). The same: one `ALERT` line and exit 1. The unit restarts the
  runner, and the start check above decides (`scripts/forward/carry-paper-loop.js:541-544`).
- *A mismatch at a start* (ruling b). With no ledger yet (O4), the runner prints one `ALERT` line, writes nothing,
  creates no ledger and exits 0. With a ledger that holds no `stopped` record, before point 0 it writes `stopped` only,
  after the POINT0 line; at or after point 0 it writes the `alert` record `OF4` and `stopped`, with no close, a null
  `closeFillSeq` and the position after the last fill in `positionUsd`, as for a stop during the restart check (section
  3.2); the evaluation then closes the position as section 3.4 says. The exchange-clock check is not made on this path,
  so the time of that `stopped` record, and the choice between before and at-or-after point 0, come from the host
  clock; the ruling is that the host clock is within 5 s of the exchange clock (`carry-paper.js:586`, `:737-743`).
- *A mismatch at a daily check* is a stop of section 3.2 with cause `OF4`.
- *A refusal after an OF4 mismatch at a start* (item 7). Once a mismatch is found at a real start, every later refusal
  of that start exits 0 as well: a config file that cannot be parsed prints one `config` `ALERT` line, and the same holds
  for a refused `CARRY_FWD_POINT0` or host. No `alert` and no `stopped` record is written, and the unit does not restart
  the runner (`scripts/forward/carry-paper.js:477-480`, `:529-532`).
- *What the refusal reasons print* (item 9). The OF4 reason, the refused `CARRY_FWD_POINT0` reason and the refused host
  reason print the value as read, uncut (`scripts/forward/carry-paper-checks.js:37-80`). It stays in the journal, which
  section 3.4 keeps out of public results.

**OF1 and ledger errors as built (errata 6).**

- *OF1 counts missed points* (item 6). A day whose decision read failed is missed: it gets a `read-failed` alert and
  counts (`carry-paper-loop.js:522-527`). At a start, the count is rebuilt from the points that have a `read-failed`
  alert and no `decision`, and from the days the restart finds missed (`carry-paper-loop.js:869-889`). A `read-failed`
  alert for a point that has a `decision` (an OF6 fill read) is not a missed day.
- *A ledger error on the `clock-skew` alert* (item 8; PR #393). A decision read that finds the clock more than 5 s off
  appends a `clock-skew` alert (`carry-paper-loop.js:400`). A `LedgerError` raised by that append is no longer caught
  as a read error: it goes to the top-level handler (`carry-paper-loop.js:422-426`, `:968-979`). A refusal (a broken
  chain, a changed ledger) stops as OF2 and exits 0; a filesystem failure is rethrown and the runner exits 1, so the
  unit restarts it.

OF5 no longer covers the test network, the account balance, an account reset or a rejected key: none exists.

Two edge cases. After OF2 (the chain is broken, so no `stopped` record can be appended) and after OF3 (the rebuilt and
recorded positions differ), the runner stops without a `stopped` record when it cannot write one, and the evaluation
takes the dead-runner path of section 3.4 where the ledger can still be read; for a broken chain it cannot compute the
criteria, and the verdict row is "Incomplete" (section 7). An OF4 stop by the runner (commit or config mismatch) or an OF5 stop before point 0, and a kill-switch stop before
point 0, write the `stopped` record
after the POINT0 line; that attempt is over, so the rule that nothing but the POINT0 line is written before point 0 is
not needed for it.

After an operational stop the cause may be fixed in a reviewed PR and the test started again as a new **attempt**,
from point 0, under a new freeze block that the operator files in a new freeze PR. A new attempt uses a new attempt id,
a new, empty state folder (so a new ledger with no `stopped` record) and a new kill-switch path, all in the new runner
config and its sha256. The old folder and kill-switch file stay untouched as the record of the stopped attempt. Without
this, the runner would find the old `stopped` record or kill-switch file and exit at start (section 6). Every attempt's
ledger and result are reported. At most two attempts; a third needs the owner's approval. A risk-limit stop is never
retried.

### 3.4 Who may stop it

- **The runner** stops itself on RL1, RL2, RL4, RL5 and OF1 to OF6, and when the kill-switch file exists.
- **The owner** may stop it at any time, for any reason. The verdict is then "Incomplete: stopped by the owner".
- **An agent or operator** may stop it only when a limit above has tripped and the runner did not stop itself, or the
  watcher of section 6 reports the runner dead. They record the evidence in the result: ledger records and the `ALERT` and `STATUS` lines (built only from
  allowlisted fields). Raw journal output is never committed or pasted into a public result.

**How to stop it**, in this order:

1. Create the kill-switch file: the absolute path in `TRADING_KILL_SWITCH_FILE`, set in the unit's environment and
   held in the runner config, so its value is covered by the config hash (the runner refuses to start if the two
   differ). Write the cause on its first line: `owner`, or `operator:RL1`, `operator:RL2`, `operator:RL4`,
   `operator:RL5` or `operator:OF1` to `operator:OF6` for the condition that held. `operator:RL3` and `operator:RL6`
   name conditions that do not exist in paper mode and are treated as `owner` lines, by the runner and by the evaluation
   alike (PR #392); so is any other text, including any other number. A running runner sees it within 5 minutes (a read error other than "no such file" counts as the file existing), closes the paper position with one paper fill, cause `stop`,
   writes the `stopped` record and exits.
2. If the runner does not report `stopped` within 10 minutes, or is not running: stop the unit
   (`systemctl --user stop carry-fwd-paper.service`). **Exception (errata 6, O1):** a runner that has tripped with a
   paper position open waits for the stop bar, up to about 30 minutes, and prints
   `ALERT | carry-fwd | stop pending | waiting for the stop bar (cause <cause>) | do not stop the unit`. While that line is
   the newest `ALERT` line and the unit is active, the operator waits and does not stop the unit: stopping it would
   leave the position open with no `stopped` record, and the evaluation would close it at a later bar (step 3). With no
   such line the 10 minutes apply.
3. Nothing else is sent anywhere, because nothing was ever sent (the **flatten command is removed**). The evaluation
   reads the ledger only (no file time is used) and closes an open position notionally, in B and C, worsened by 2 ticks,
   at the taker fee, and states that it did. The close depends on how the ledger ends (errata 6; `src/forward/evaluate.js:195-240`):
   - *No `stopped` record (the runner is dead).* The close is at the open of the bar starting at the first 08:00 UTC
     point **strictly after** the ledger's last dated snapshot: the last `snapshot` of any reason except `restart`,
     whose `pointMs` is null and which never dates anything (J6). With no such snapshot it is point 0 plus one day. The
     position closed is the last fill's `positionAfter`.
   - *A `stopped` record with a closing fill:* that fill is the close, at its own bar, and nothing is added.
   - *A `stopped` record with a null `closeFillSeq` and a non-zero `positionUsd`* (the runner did not close: the stop bar
     could not be read, or the stop came during the restart check or at a start): the close is at the **trip bar** as
     section 3.2 defines it (J3). The evaluation takes the trip time from the `atMs` of the newest `alert` record that
     carries the stop's code (the cause with any `operator:` prefix removed) and rounds it up to the next whole minute.
     An owner stop writes no `alert` record, and a stop whose alert is missing has none to read; for these the trip time
     is the `atMs` of the `stopped` record. That record is written only after the runner's wait for the stop bar, up to
     about 30 minutes after the trip, so its `atMs` is not used when an alert exists. The runner writes that alert with the
     same trip time it used to pick its own stop bar (PR #388; section 3.2), so the evaluation's bar is the runner's bar.
   - *A `stopped` record with cause `end`:* the close is at P (ruling B), as section 3.1 says, whatever time the record
     carries.
   - *A `stopped` record with a null `closeFillSeq` and no position:* there is nothing to close.
4. Leave the kill-switch file in place. The attempt is over. A later attempt never reuses it (section 3.3).

Every stop writes a `stopped` record with a `cause`, so that each way of stopping maps to exactly one row of section 7:

| How it stopped | `cause` written | Section 7 row |
|---|---|---|
| The runner trips RL1, RL2, RL4 or RL5 | `RL<n>` | Stopped by a risk limit |
| The runner trips OF1 to OF6 | `OF<n>` | Incomplete |
| Point P | `end` | judged on the criteria |
| Kill-switch file, first line `operator:RL1`, `operator:RL2`, `operator:RL4`, `operator:RL5` or `operator:OF1` to `operator:OF6` | that string; for `operator:RL<n>` the `alert` written with the stop has code `RL<n>` (errata 2) | Stopped by a risk limit, or Incomplete |
| Kill-switch file, first line `owner`, `operator:RL3`, `operator:RL6`, any other text, empty or unreadable | the RL1, RL2, RL4 or RL5 condition, or OF2 or OF4, that the runner finds on its next check, if one holds (whoever made the file); otherwise `owner`. RL1 holds here only on its own rule: two consecutive daily points over the limit, counted per point; one over-limit point is not RL1 (errata 6, item 4; PR #393; `carry-paper-limits.js:251-260`, `:380`) | as that condition, or Incomplete |
| Runner dead, no `stopped` record | none is written. The evaluation reads the kill-switch file's first line when `--kill-switch` names a file (section 4.3). A first line `operator:RL1`, `operator:RL2`, `operator:RL4`, `operator:RL5` or `operator:OF1` to `operator:OF6` is the cause as written (errata 6, item 5; PR #392; `src/forward/evaluate.js:42-44`, `:237-239`). With `owner`, `operator:RL3`, `operator:RL6` or any other number or text, an empty or unreadable file, or no file at all, the evaluation takes the first of these conditions that the ledger shows, and `owner` when none holds: RL1 (the last two distinct daily points, each taken by its last `daily` or `end` snapshot, both over 1.10 x equity x mark; a `restart` or `stop` snapshot, or a second snapshot of one point, is not a second point; #396, `src/forward/evaluate.js:152-161`, `:163-174`), RL2 (the last snapshot long), RL4 (more than one `rebalance` fill at one point), RL5 (the last snapshot's drawdown above 35% in USD or in BTC), OF1 (two or more missed days up to the close point). OF2 to OF6 are never inferred (errata 6, J7) | as above |

The condition decides, not who acted: an owner stop while RL5 holds is recorded as `RL5`. **Stated limitation (errata 6
delta, found in the delta check of PRs #388, #392 and #393):** `conditionNow` reads the newest point's line, which is the `daily` snapshot
when that point's decision is not yet written. At a start with a kill-switch file present, after a restart between a
point's `daily` snapshot and its decision, an owner line is recorded as RL1 when the previous point and that snapshot's
position are both over 1.10 x equity x mark, although the decision of that point (which may bring the position back)
has not been made. Direction: the verdict reads "Stopped by a risk limit" where "Incomplete: stopped by the owner" may
be fairer. Size: one daily point, and only with a kill-switch file present at that restart; no run without a
kill-switch file is affected, and no stop or verdict arises from it (`carry-paper-limits.js:251-260`). The ledger accepts exactly
these causes: `RL1`, `RL2`, `RL4`, `RL5`, `OF1` to `OF6`, `end`, `owner` and `operator:` followed by one of `RL1`,
`RL2`, `RL4`, `RL5`, `OF1` to `OF6` (`src/forward/ledger.js:91`).

## 4. The pass bar

Fixed now. Every threshold below is computed by the evaluation command of section 4.3, never by hand.

### 4.1 Criteria

| # | Criterion | Threshold | On |
|---|---|---|---|
| F1 | **Decision parity.** (a) For every logged decision, the frozen `signal` and `direction` on the funding rows the runner recorded give the state it recorded, with exact equality of `direction`, `annualisedFunding`, `rowsUsed` and `coverage`, and of skip against non-skip (errata 6, J15; `src/forward/evaluate.js:365-396`). (b) The logged state equals C's state at every daily point | (a) no exception. (b) at most one point differs, and only a missed decision (OF1) or a point where the logged rows and C's rows differ (each such point named, with both row sets) | the `decision` records, C |
| F2 | **Return agreement.** The whole-account return over the window, in USD and in BTC | B within ±tau of C, where tau = 0.25 percentage points + 0.65 percentage points x (number of state-change fills in B) | B, C |
| F3 | **Drawdown agreement.** The whole-account maximum drawdown of the daily equity, in USD and in BTC | B's at most C's + tau | B, C |
| F4 | **Income net of every cost** (judged unless the result is "Too few to tell", section 7). Funding received minus fees minus slippage, over every fill and every hour held, in USD (each item at its own price: funding per bar at that bar's own open, fees and slippage per fill; errata 6, J10) | at least 0 | B |
| F5 | **Whole-account drawdown.** Maximum drawdown of the daily equity | at most 30%, in USD and in BTC | B |
| E1 | Every daily decision recorded between 08:00:00 and 08:03:00 UTC (the `decision` record's `atMs`) | at most one missed | the `decision` records |
| E2 | For every `paperFill` with cause `rebalance`: its amount equals the frozen rule's \|target - position\| from the decision's recorded equity and price, to 10 USD, and the position after it equals the target, to 10 USD. For a fill with cause `end` or `stop`: it is a buy for exactly the open short, at the bar that sections 3.1, 3.2 and 3.4 name, and the position after it is 0; an `end` fill's bar is the first bar at or after P (the bar starting at P when it exists), and an `end` snapshot for P must exist (errata 6, J13). The bar of a `stop` fill is found from the newest trip `alert` of the stop's code: its `atMs` is the runner's own trip time, the same value the runner used to pick the stop bar, so that bar is the `atMs` rounded up to the next whole minute and E2 compares it exactly (PR #388; `src/forward/evaluate.js:102`, `:108-117`, `:440`, `:454`). No other fill exists. Also exceptions (errata 6, J14): a decision whose `positionBefore` differs from the position after the previous fill by more than 10 USD, and a `trade` decision that has no fill unless the `stopped` cause is exactly `OF6` | no exception | the `decision` and `paperFill` records |
| E3 | *Replaced.* The old E3 compared the ledger with an exchange's transaction log and is removed (it needs real fills). New: B's daily equity rebuilt from the ledger's fills and the final public data equals the runner's `snapshot` for the same point within 0.01%, and every `paperFill`'s recorded price, fee and `realizedBtc` equal the rebuild's. The runner's `daily`, `end` and `stop` snapshots are compared and its `restart` snapshots are not (errata 6, J11); the comparison is of equity, in BTC within 0.01% and in USD within a relative 1e-4, and a `stop` snapshot is compared with B rebuilt after the stop fill at the stop bar. A day with no 07:59 bar by the deadline has no snapshot and no decision, only a `read-failed` alert, counts as missed under OF1, and is not compared. A day that is not missed and has no `daily` or `end` snapshot is an exception (errata 6, J12), except point 0 and, for a stopped attempt, the point at which the evaluation closes; the check applies once the ledger holds a snapshot of any kind. A restart between a point's `daily` snapshot and its decision leaves two `daily` snapshots for that point: the last one is compared with the rebuild, and an earlier one must agree with it (the same `positionUsd`, and `equityBtc` within the 0.01% tolerance), otherwise it is an exception (#396; `src/forward/evaluate.js:473-525`) | no exception | `snapshot` and `paperFill` records, B |
| E4 | After every restart at or after point 0, the position was rebuilt from the ledger (by the OF3 rule: the fills recorded before the last snapshot; E4's own choice, unlike OF3 in the runner, is that a restart snapshot does not count as the last snapshot) and equalled the last snapshot's before any fill, and the `restart` alert's `positionUsd` equals the position rebuilt from the whole ledger at the alert; both within 10 USD, and a value that is not a finite number is an exception; a `restart` alert whose `seq` is not an integer is an exception (errata 4); E4 also fails when the number of `restart` snapshots differs from the number of `restart` alerts, counted once for the whole ledger (the comparison uses the OF3-rule position, which the evaluation rebuilds itself from the ledger; the `alert` record with code `restart` stores the position rebuilt from the whole ledger, what the account holds, errata 2). E4 skips restart snapshots when it chooses the last snapshot because a restart snapshot is the rebuild's own output: on a later restart it would match the rebuild by construction and prove nothing. E4 is therefore stricter than the runner's OF3 on a ledger with more than one restart, since OF3 takes the newest snapshot of any reason | no exception | `paperFill`, `snapshot` and `alert` records |

The test passes only if every criterion holds and the result is not "Too few to tell" (section 7).

### 4.2 Why each threshold

- **F1.** The backtest and the runner call the same frozen functions on the same rows, so with the same inputs any
  difference is a bug. One missed day is allowed because a host can restart. A row-set difference is allowed because
  the endpoint, not the code, decides which rows exist at 08:00. Each one is named, so a reader can judge it.
- **tau in F2 and F3, unchanged by this amendment.** PR #335 set tau from the minutes between 08:00 and a live fill
  on the test network: on 365 days to 2026-12-04, the absolute move of BTC-PERPETUAL on the main market from the 08:00
  open to the 08:09 close had a 99th percentile of 0.614% (median 0.082%; evidence.json, `open_moves`), and a state
  change moves one equity's worth, so 0.65 points per state-change fill. In paper mode B and C fill at the same
  08:00 open, so that gap no longer exists, and tau is **kept as pre-registered**, now far looser than the
  differences B and C can have. The fixed 0.25 points cover contract rounding (10 USD on an account of 1 BTC: at most
  0.033% a fill at a price of 30,000 USD or higher, under one seventh of 0.25 points), the resizes B and C make from
  their own equity, and a late funding row. A test with one round trip has tau = 1.55 points. **Power:** C is the same
  rule replayed on the same main-market data, not a forecast made in advance, and tau is several times carry's whole
  income over the window (about 2.0% a year in the holdout year, so about 0.3% over 56 days). A pass on F2 and F3
  therefore says the runner's account matches the rule's; it says nothing about carry's economics, and in paper mode
  it is a weaker check than it was on a real order path.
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

After point P, in a clean checkout of the commit that merged the freeze PR (the forward frozen commit with only the freeze block filled, section 5.1; the guard reads that filled block from this working tree, so the frozen commit itself, whose block is unfilled, is refused with `FORWARD_NOT_FROZEN`). Before the first run, `git status --porcelain` must print nothing and exit 0, and `git rev-parse HEAD` must name that merge commit (the merge commit of the freeze PR on master: on the PR page, or in `git log --first-parent -1 -- docs/go-no-go/forward-test-carry-testnet.md`, which is also correct for a squash merge); write the expected value down first, because the guard logs HEAD and an allowed read through a wrong tree is spent. To run the command again after a refusal that the guard logged, the only change the tree may hold is the line the guard appended to `eval/holdout-access.jsonl` (and the `--out` folder): check it with `git status --porcelain -- . ':!eval/holdout-access.jsonl' ':!forward'`, which must print nothing, and never revert or edit the log:

```bash
node scripts/data/fetch-deribit-history.js --instrument BTC-PERPETUAL --to <E plus 1 hour, ISO time>
node --max-old-space-size=12000 scripts/forward/carry-evaluate.js \
  --ledger <attempt ledger folder> --approval-id ruling-279-2026-12-05 --out forward/<attempt id> \
  --kill-switch <the attempt's kill-switch file>
```

The last line is for an attempt whose runner died with no `stopped` record, and is left out otherwise (errata 6, J8).

`E` is P, or, for a stopped attempt, the start of the bar at which the evaluation closes (section 3.4): the closing fill's bar when the ledger holds one, P for a `stopped` cause `end`, the trip bar for a stop that closed nothing, and, with no `stopped` record, the first 08:00 UTC point strictly after the last dated snapshot. A stop with no position to close ends at the point of the last `end` snapshot, else of the last dated snapshot, else at point 0 (errata 6). `--to` is exclusive, so
E plus 1 hour includes the funding row stamped E and every 1-minute bar before E. The evaluation command cuts every
series at E and reads nothing after bar E. It reads the open of the bar starting at E, for the closing fill. Under
errata 3, funding for the bar starting at E is not charged, in B and C alike. The fetch
is not behind the holdout guard: it downloads public data and loads nothing into a backtest. The guard is a tripwire
on the repository's own loaders, not access control ([eval-holdout.md](../eval-holdout.md), "Limits"). The window's
main-market funding is also read every day by the runner, by design. What keeps the test blind is that every rule,
threshold and the approval id are fixed before that data exists; the guard records the one evaluation.

`scripts/forward/carry-evaluate.js` exists (section 9, item 6; PRs #354, #362 and #369). Its contract is:

- It calls the holdout guard **once**, through `withForwardRead`, with purpose `forward` (section 9, item 5) and the
  approval id `ruling-279-2026-12-05`, for the range from 8 days before point 0 to 1 minute after E (errata 3: the
  closing fill needs the bar starting at E). That covers the signal's warm-up and the window. The guard allows only
  ranges that start at or after 2026-12-01 08:00 UTC, the end of the spent holdout; point 0 is never before
  2026-12-09 08:00 UTC (section 3.1), so the range always qualifies. The post-test read uses `withForwardRead`: the one
  logged call opens a grant for exactly that range, inside which the data loaders' `research` reads are allowed and
  nothing else is; the grant ends with the work ([eval-holdout.md](../eval-holdout.md)). A refusal throws before any
  data is read.
- It runs C through the backtest's `replay` with the config of section 2 (errata 3: not as a trial). It adds no trial
  and writes nothing into `eval/trials/`.
- It builds B from the attempt's ledger and the same main-market data with the paper-account module of section 1.5. It
  closes B's and C's open positions at P as section 3.1 says, or at a stop as section 3.4 says.
- `--kill-switch <file>` (errata 6, J8) is optional and takes one path. The command reads the file's first line before
  the guard call and uses it only for the dead-runner cause of section 3.4: a line `owner`, `operator:RL3`, `operator:RL6`
  or any other number or text names no cause, and the ledger's condition or `owner` is used (errata 6, item 5; PR #392). A missing file, or no option, gives no named
  cause; any other read error gives an empty line, which names none. No other option exists
  (`scripts/forward/carry-evaluate.js:125-189`, `:289`).
- With `--reproduce` it runs the reproduction check of section 5.1 and makes no network call; nothing else in this
  list applies to that mode. It exits 0 on REPRODUCED and 1 on a mismatch, printing the count and the first differing
  row.
- It computes F1 to F5 and E1 to E4, the reported series of section 2, and the verdict row of section 7. It writes
  them to `forward/<attempt id>/result.json` and a `report.md`. It takes no threshold, seed or tolerance option.
- As built (errata 6): the command opens the ledger and verifies the chain before the guard call, and a chain that does
  not verify gives an "Incomplete" result, written with exit 0 and with no guard call. It finds `E` before the guard
  call, and a `stopped` record whose closing fill is not in the ledger exits 1 with nothing spent. Right after the
  guard call it writes a provisional "Incomplete" result with its inputs, and a failure after that call rewrites it as
  "Incomplete" with the error. It exits 0 for any written result and for REPRODUCED, and 1 for an error or a mismatch.

The bars are read only inside the grant. The bar store makes no guard call of its own, so the command asks the guard
for the bars' range with purpose `research` before it reads them: a range wholly inside the open forward grant is
allowed, a range that reaches outside it is refused by the guard (`HOLDOUT_LOCKED`), and a range that no open grant
covers is refused with `BARS_OUTSIDE_GRANT` (errata 4).

The guard reads the freeze document from the working tree of the checkout it runs in (the committed path, as a file,
not a git object: [eval-holdout.md](../eval-holdout.md), "The forward approval id is pinned"). A change to the
freeze block that is not committed would therefore be read. For the checkout the runner runs in, the unit's
clean-tree check at start (section 3.3, OF4) and the runner's commit check at every start and daily check make that
tree the frozen commit's. For the evaluation, the operator runs the command in a clean checkout of the commit that merged the freeze PR
(the one command above says), where the freeze block is filled, and the guard logs that checkout's HEAD commit.

A command that refuses or fails leaves the verdict "Incomplete" until it runs. A refusal before the guard call spends
nothing and may be retried. After the guard call the read is spent, and a second read needs a new approval id, which
the result states. A spent read is terminal: a second read needs a new approval id, a new ledger and an owner
decision.

### 4.4 What a pass would and would not mean

A pass would mean:

- F1: the runner made the frozen rule's decision every day;
- F2 and F3: the paper account built from the logged decisions, on main-market prices, funding and the frozen fees,
  matched the same rule replayed on the same data, within tau. This checks the runner, not carry (section 4.2,
  "Power");
- F4: on data that did not exist when this was written, carry's income, as modelled from the published hourly rates,
  covered every cost of every fill;
- F5: the account's drawdown stayed inside what the holdout year showed;
- E1 to E4: the runner, its restarts and its ledger worked for the whole window.

F1 and F4 are the evidence a pass adds: F1 that the runner is the rule, F4 that the rule's income, as modelled, covered its costs on
unseen data. Nothing else in a pass speaks to carry's economics.

A pass would not mean:

- **That carry has an edge.** One window of 8 to 26 weeks, usually one or two round trips, cannot show a Sharpe ratio
  different from 0. In the holdout year a full year of whole-account USD returns gave a Sharpe ratio of 0.43 with a
  standard error of 1.00 (verdict). The go/no-go evidence for an edge is still the out-of-sample stage, which was not
  blind for carry, and the holdout year, which held two round trips. This test adds forward evidence of the same kind,
  not a significance test.
- **That the funding income was received.** F4's funding is modelled from the published hourly `interest_1h` and valued
  at the bar's open, not at the exchange's index price (which the rows also carry). The mapping was never reconciled to
  a real funding payment, because the test reads nothing private.
- **That real orders fill like paper fills.** The paper fill is the bar's open plus two ticks of slippage, booked at
  the decision's bar even when the decision and the fill are read minutes later: it is not adjusted for latency. A real market
  order meets a real book, a queue, rejections and outages. No order was sent, so none of this was tested.
- **That the margin path is safe in a crash**, unless one happened during the window and an exchange margin model were
  applied. None is.
- **That live trading should start.** A pass leads to a decision request to the owner, and a short test-network order
  check before any live decision (outside this document), nothing else.

A fail means the forward evidence contradicts the backtest or the risk the owner saw, or the runner did not do what the
rule says. Either way, real-money trading is not proposed.

## 5. Blindness and integrity

### 5.1 Frozen before the start

Once every item of section 9 has merged, the master commit at that moment is the **forward frozen commit**. The
runner runs that commit, and only that commit, from a dedicated clean checkout, for the whole attempt. The pre-start
checks of section 6 run on it. Then a short PR, branched from it, fills the freeze block (section 10) and changes
nothing else. That PR's merge starts the clock for point 0 (section 3.1). The runner never needs the block in its own
tree. It reads the two values OF4 compares against from the unit's environment: `CARRY_FWD_EXPECTED_COMMIT` (the
forward frozen commit) and `CARRY_FWD_CONFIG_SHA256` (the runner config's sha256). The operator copies both from the
block into the unit before the pre-start checks; both are known before the freeze PR opens. The runner checks them at
every start and at every daily check. The unit file itself is not hashed. The operator may set in it only
`CARRY_FWD_EXPECTED_COMMIT`, `CARRY_FWD_CONFIG_SHA256`, `CARRY_FWD_POINT0` (section 3.1) and
`TRADING_KILL_SWITCH_FILE` (it must equal the config's value). There is no key, no key file and no host variable: the
host is in the hashed config. The one other permitted difference is the `--scratch-state <dir>` flag, used only on the
rehearsal unit and in `--preflight` runs (section 6); with it the runner never records a decision. The block names:

- the forward frozen commit and the code it holds: the public data reader, the runner, the ledger, the watcher, the
  evaluation command and the guard purpose, each with the merge commit of its PR;
- the sha256 of `g2-carry.run.json`, `carry.js` and `tsmom.js`, which must equal section 1.1. Any difference
  invalidates the test;
- the sha256 of the runner's own config (the main-market host, the label, the state folder, the kill-switch path, the
  timings of section 1.5, the reader's transport limits, the runner constants of section 6, and the sha256 of
  `package-lock.json`);
- the main market's 7-day signal and the rule's state when the block is written (section 3.1);
- the attempt id (point 0 itself is set by the merge time, section 3.1, and written as the first line of the attempt's
  ledger);
- the fee fields of BTC-PERPETUAL from `public/get_instruments` on the main market when the block is written, as a
  check that the frozen fee of section 1.5 still equals the exchange's; the paper rule uses the frozen value either
  way;
- a **reproduction check**. The backtest code has changed since the go/no-go freeze merge `05736f0` (the simulated
  broker, runner and historical connector among others), and C runs at the forward frozen commit. So, at that commit,
  `g2-carry.run.json` is run once on the research period. Its fills must equal the committed
  `docs/reports/2026-12-05-go-no-go-results/outputs/runs/gng-g2-carry-a1/fills.json` (42 entries), field for field. Its
  hedged-day series must equal the committed `judged-daily.json` in the same folder, point for point. Ledger sha256
  equal to `902ba0b6f26f002dacbd72bc1959b98e55df27e019b830f3a28e5c27658a0f82` is reported but not required, because a
  ledger format change alone would alter it. If the check fails, the test does not start. A change to carry's backtest
  path since `05736f0` would be a change to the strategy that passed. It is explained and resolved in a reviewed PR
  first. It is the first of the pre-start checks of section 6;
- the approval id `ruling-279-2026-12-05`, which is both the owner's decision for the paper test (O1) and the id of
  the one forward read (O2), so the read cannot be chosen after the test;
- the paper starting equity, 1 BTC (section 10).

### 5.2 No change during the test

No parameter, threshold, timing, host, label, sizing, fill rule or code change during an attempt, for any reason. A
defect found during the test is reported, and the attempt is stopped only if it is an operational failure of section
3.3. Then the fix and a new attempt follow section 3.3. Nothing seen in B or C during the test may change this
document. The operators can see the paper account every day; that is why no criterion depends on when anyone looks,
and why only the limits of section 3 may stop it.

### 5.3 The data reader, the ledger and their records

This section is the one interface that the reader, the ledger, the runner and the evaluation are all built to. The
data build (the reader, the ledger, the paper-account module, the evaluation, the guard purpose) and the runner build
(the runner, risk limits, unit and watcher) both build to it. **Ownership:** the reader and the ledger belong to the
data build; the runner only calls them.

**The data reader (data build, section 9 item 1), injected into the runner.** A public-only client of the main market:

| Call | Returns | From |
|---|---|---|
| `serverTime()` | `{ms}` | `public/get_time` |
| `fundingRows({fromMs, toMs})` | the rows with `fromMs < time_ms <= toMs`, exclusive below and inclusive above, as `{time_ms, interest_1h, interest_8h}`, oldest first, hourly, as the exchange returned them (the names the frozen `signal` reads). The reader applies that window itself after the call, so the exchange's own end handling does not matter (`src/forward/publicreader.js:309-311`). The window matches the frozen rule's `t - 7d < time_ms <= t`: the runner calls `fundingRows({fromMs: t - 7d, toMs: t})`. A unit test covers the 168-row boundary of the 7-day window | `public/get_funding_rate_history` |
| `minuteBars({fromMs, toMs})` and `minuteBar(ms)` | bars `{time_ms, open, close}` for the 1-minute bars that start in `[fromMs, toMs)`, oldest first; `minuteBar` returns the one bar that starts at `ms`, or null. The exchange's `end_timestamp` is taken to be inclusive, so the reader requests `toMs - 1` and drops any bar that starts at or after `toMs` | `public/get_tradingview_chart_data`, resolution 1 |

- It calls only those three `public/` methods, with a fixed allowlist. It builds no `private/` request, signs nothing,
  reads no API key or secret variable, and sends no authorization header. A test shows that asking it for a
  `private/` method, or for any method outside the allowlist, throws before any network call. Its host is fixed by the
  runner config and must be exactly `www.deribit.com`.
- It does not retry, fill gaps or interpolate: the retries and deadlines are the runner's, fixed in section 1.5. The
  reader makes no retries (`src/forward/publicreader.js:18-19`): one call is one request. A
  failed call throws a `PublicReadError` with a `retriable` flag. A bar that the exchange did not return is not
  returned.
- **A malformed row throws, it is not dropped.** A funding row inside the window that is not on a whole hour, or whose
  `interest_1h` or `interest_8h` is not a finite number, makes the call throw a non-retriable `PublicReadError` with
  code `bad-shape` (`publicreader.js:313-317`). Corrupt data never enters a decision silently: the runner treats the day
  as missed under OF1. Duplicate hours collapse to the first row seen (`publicreader.js:318-321`).
- It passes on only the fields above. Other fields of the exchange's reply, such as index prices, are dropped. Every
  returned number must be finite, or the call throws.
- **Transport, fixed.** It uses https only. It matches the host and the method by exact string equality, never by
  prefix. A redirect (a 3xx reply) is a non-retriable `PublicReadError` and is never followed. It refuses to run when
  any of `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, `https_proxy`, `http_proxy`, `all_proxy`, `no_proxy`,
  `NODE_OPTIONS`, `NODE_USE_ENV_PROXY`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` or
  `SSL_CERT_DIR` is set in its environment. It has a request timeout of 10 seconds, a response limit of 5,000,000
  bytes, a size of at most 5,000 bars a call (the call size of `scripts/data/fetch-deribit-history.js:16`, so a longer
  range is split into calls) and a limit of 20,000 rows in one read, all in the runner config, and it throws past any
  of them. **As merged**, the reader is `createPublicReader({host, timeoutMs, maxResponseBytes, maxRows,
  maxBarsPerCall, fetchImpl, env})` in `src/forward/publicreader.js:185-187`, with defaults of 10,000 ms, 5,000,000,
  20,000 and 5,000 (`publicreader.js:46-53`). The row limit's option is named `maxRows`. The module exports
  `createPublicReader`, `PublicReadError`, `PUBLIC_METHODS` and the constants (`publicreader.js:443-444`). A funding
  window longer than 30 days is read in consecutive requests of at most 30 days (`publicreader.js:49-50`). Item 1 of section 9 has a unit test for each of
  these, including a mocked 301 to another host and one test per environment variable above.
- **Difference from the runner build's interface (comment on #336).** The runner build named three reads: funding rows, the 1-minute close
  and server time. The reader keeps all three, and adds two things the fixed fill and funding rules need. (1) The
  bar's **open**, as well as its close: the fill is the open of the bar starting at 08:00 (section 1.5), which is not
  the 07:59 close, so a close alone would not be faithful to the backtest. (2) A **range** form for bars: funding is
  charged per bar on that bar's open, which takes the bars of a day in one call. `minuteBar(ms).close` is the runner build's
  "1-minute close".

**The ledger (data build, section 9 item 3), injected into the runner.** One append-only JSON Lines file, `ledger.jsonl`,
in the attempt's state folder (outside the repository), one chain for every kind (PR #335 had one file per kind). The
runner calls:

| Call | Does |
|---|---|
| `append(kind, record)` | `kind` is one of `decision`, `paperFill`, `snapshot`, `alert` or `stopped`. It adds `seq`, `kind` and `prev`, checks the record against that kind's allowlist, writes one line, and flushes it before returning. It refuses the `point0` kind and any other kind |
| `firstLine()` | returns the POINT0 line (below) |
| `last(kind)` | returns the newest record of that kind, or null |
| `verifyChain()` | reads every line and returns `{ok, lines, headSha256, firstBadSeq}`: the chain, the contiguous `seq`, the first line's kind, and every line's allowlist |

The ledger is `src/forward/ledger.js`. It is created by `createLedger({dir, point0})` (`ledger.js:497`), which writes the POINT0 line and fails if `ledger.jsonl` exists.
The state folder has mode 0700, the file is created exclusively and never through a symlink, and every line is flushed
before the call returns. The runner calls `createLedger` exactly once: at its first start, when the state folder holds
no ledger, after the checks on the commit, the config, `CARRY_FWD_POINT0`, the host and the clock (section 6). At every
later start it calls `openLedger({dir, expectedPoint0})` (`ledger.js:530`), which runs `verifyChain()` and checks that
the POINT0 line equals the expected value built from `CARRY_FWD_POINT0`. `--preflight` on the attempt's real state folder calls neither: it reports whether it would create or open. With
`--scratch-state` it calls them on the scratch folder, as a start would, and records no decision. `records(kind)` returns
every record of a kind, oldest first, and is **public, for the runner as well as the evaluation** (`ledger.js:454`).
The runner's restart rebuild reads every `paperFill`, and its count of missed days for OF1 reads every `decision` and
`alert`. **Difference from the runner build's interface:** a sixth kind, `point0`, exists, but only as line 0, written by the creation call; `append`
cannot write it. The runner build's five kinds and four calls are unchanged.

**Every line** is one JSON object with: `seq` (0 for the POINT0 line, then 1, 2, ...), `kind`, and `prev` (the sha256
in hex of the previous line's bytes without its newline; 64 zeros on line 0, the same chaining as
`eval/holdout-access.jsonl`). Times are epoch milliseconds from the exchange's clock; prices are USD; amounts of BTC
are BTC; a position is a signed USD amount. Numbers are finite and not rounded. Every kind below also carries `atMs`,
the exchange's time when the record was written.

**The POINT0 line** (kind `point0`, line 0): `point0Ms`, `point0` (ISO UTC string, exactly 08:00:00), `attemptId`
(matching `^[a-z0-9-]{1,32}$`), `commit`
(the forward frozen commit, 40 hex), `configSha256` (64 hex), `startingEquityBtc` (1), `approvalId`
(the literal `ruling-279-2026-12-05`, an enum of one value), `schema` (1).

**`decision`** (one per daily point from point 0 at which the decision read succeeded, written by 08:03:00 whether the day trades, holds or skips; a missed day has none, only a `read-failed` alert, and P has none, only its `end` snapshot; errata 6). The
fields map to the backtest's decision record (`src/strategies/carry.js:187-203`): `pointMs` (its `time`), `barMs`
(start of the bar whose close is `price`), `price` (its `close`), `rowsUsed` (its `funding_rows`), `coverage`,
`annualisedFunding` (number or null), `equityBtc` (its `equity`), `positionBefore` (its `current_position`), `direction`
(-1, 0 or null on a skip), `target` (its `target_position`), `action` (`trade`, `hold` or `skip`), `reason` (a closed enum: `at target`, `direction change`, `outside band`, `inside band`, the four strings that
`rebalanceDecision` returns at `src/strategies/tsmom.js:164-175`, or `coverage` for a skipped day; a test rejects any other string).
On a skipped day the frozen `signal` returns the text `funding known for <n> of the last <hours> hours, below
minCoverage` (`src/strategies/carry.js:130`) and `CarryStrategy` records it as its reason (`carry.js:189-190`). The
runner stores `coverage` instead, with the numbers in `rowsUsed` and `coverage`, and the parity test of section 9 item 2
maps that text to `coverage` before it compares reasons, `orderAmount` and `side` (`buy`, `sell` or null). It adds
what the live runner must record so that F1 can be checked: `fundingRows` (every row the decision read, as
`{time_ms, interest_1h}`, the rows with `pointMs - 7 days < time_ms <= pointMs`), `lastRowMs`, `balanceBtc`,
`retries` (reads retried) and `clockSkewMs`. **Every `decision` field is required and the allowlist is exact**
(`src/forward/ledger.js:96-134`). A decision on a hold or skip day carries `orderAmount` 0 and `side` null.

**`paperFill`** (one per paper fill; section 1.5): `cause` (`rebalance`, `end` or `stop`), `pointMs` (the decision's
point, or P for an end close; null for a stop), `decisionSeq` (null for a stop and for an end close; `pointMs` is P for an end close), `barMs` (the bar whose open was used), `laterBar` (true if
the nominal bar was absent and a later one was used), `side`, `amount`, `open`, `fillPrice`, `slippageTicks` (2),
`tickSize` (0.5), `feeRate` (0.00035), `feeBtc`, `realizedBtc`, `positionAfter`, `averagePriceAfter` (0 when flat; the ledger also accepts null, and only when the fill leaves the
account flat), `retries`.

**`snapshot`** (at every 08:00 point before the decision, at P, at a stop, and after a restart): `reason` (`daily`,
`end`, `stop` or `restart`), `pointMs` (null for a restart snapshot, and only for a restart snapshot; `ledger.js:164-167`; for a stop snapshot, the open time of the stop bar, the bar used for the paper close, errata 2), `markBarMs`, `markPrice` (the 07:59 close used), `balanceBtc`, `equityBtc`,
`equityUsd` (`equityBtc x markPrice`), `unrealizedBtc`, `positionUsd`, `averagePrice` (0 when the account is flat, the paper-account module's encoding; the ledger also
accepts null, and only when flat), `realizedBtcCum`, `feesBtcCum`,
`fundingBtcCum`, `fundingThroughMs` (the first bar not yet charged), `pendingFundingHours` (hour starts not yet
accrued, at most 72), `peakEquityUsd`, `peakEquityBtc`, `drawdownUsd`, `drawdownBtc` (fractions, for RL5). Peaks update only on daily and end snapshots.
**Marks and peaks by reason (errata 6, O15):** a `daily` snapshot marks at the 07:59 close; an `end` snapshot at the
07:59 close, or at the latest bar before P within 24 hours when the end read falls back (section 1.5); a `stop` snapshot
at the close of the stop bar, with `pointMs` and `markBarMs` both that bar's start; a `restart` snapshot at the latest
bar that starts before the current whole minute, which can be at any time of day. A `restart` or `stop` snapshot works
out its peak and drawdown fields from the running peaks and its own equity but does not move them, so its
`peakEquityUsd` and `peakEquityBtc` can exceed the running peaks; RL5 reads the last `daily` or `end` snapshot. The
ledger validates none of this (`src/forward/ledger.js:164-175`).

**`alert`**: `code` (one of `read-failed`, `skipped-day`, `late-row`, `missing-bar`, `clock-skew`, `restart`, `RL1`, `RL2`,
`RL4`, `RL5`, `OF1` to `OF6`), `pointMs` (or null), `positionUsd` (for `restart`, the position rebuilt from the whole ledger, what the account holds; the position rebuilt by the OF3 rule, from the fills recorded before the last snapshot, is used only in the OF3 and E4 comparison and is not stored; else null; errata 2) and
`values` (an array of at most 4 finite numbers). The text of the `ALERT` line and its next action are fixed
templates chosen by `code`, with only `values` filled in. No free text is stored.
The **ALERT lines** are not all code templates (errata 6, O9; `scripts/forward/carry-paper-loop.js:117-136`,
`scripts/forward/carry-paper.js:422-426`, `:478`): a refused start, an OF4 mismatch, an unexpected error, `stop pending`
and a failed restart read print lines that carry text, and none of that text is stored in a record. An error message
is cut to its first line and 200 characters, and every character outside printable ASCII, and every `|`, becomes `?`
(PR #386). The reasons of an OF4 mismatch, of a refused `CARRY_FWD_POINT0` and of a refused host are built from the
value as read and are not cut, and a failed restart read prints the message of the rebuild error. One OF4 trip prints
two lines, the OF4 line and then the code line of the stop, and a third, `stop pending`, when a position is open at a
daily check; an OF4 mismatch at a start with no ledger prints one.

**`stopped`** (the last line; exactly one per attempt): `cause` (exactly `RL1`, `RL2`, `RL4`, `RL5`, `OF1` to `OF6`,
`end`, `owner`, or `operator:` followed by `RL1`, `RL2`, `RL4`, `RL5` or `OF1` to `OF6`; section 3.4 and
`ledger.js:91`), `positionUsd` (after the close), `closeFillSeq` (the closing `paperFill`'s `seq`, or null),
`lastSnapshotSeq` (null when no snapshot exists yet, otherwise the newest snapshot's `seq`; `ledger.js:182-185`). No
free text is stored.

**The paper-account module (data build, section 9 item 3; `src/forward/paperaccount.js`).** One pure module, no I/O,
that implements section 1.5. The runner and the evaluation call these exports and nothing else computes the account:

| Export | Does |
|---|---|
| `newAccount(startingEquityBtc)` | the account at point 0: balance 1 BTC, no position, `fundingThroughMs` null, no pending hours |
| `applyFill(account, {side, amountUsd, bar, cause})` | books a market fill at `bar.open` plus or minus 1.0 USD, the taker fee, the realised profit and the new average price (0 when the fill leaves the account flat, `paperaccount.js:93-96`); returns the new account and the fill's field values for a `paperFill` record. **Funding for the fill's own bar T is charged on the position held before the fill:** the new position starts at bar T + 1 minute (`paperaccount.js:103`, read by `advance` at `paperaccount.js:166-169`) |
| `advance(account, {fundingRows, bars, toMs})` | charges funding for every bar that starts in `[fundingThroughMs, toMs)` on the position held before the bar's fills, using only hours whose row is in `fundingRows` (or whose gap a later row closes); moves `fundingThroughMs` over whole hours only; returns the new account, whose `pendingFundingHours` lists the hours not yet charged |
| `snapshotOf(account, {markPrice, markBarMs, peaks})` | the `snapshot` fields (the caller passes the previous snapshot's peaks) (balance, equity, unrealised profit, cumulative fees, funding and realised profit, pending hours) |
| `rebuild({point0, paperFills, fundingRows, bars, endMs})` | the account and the daily equity series from the ledger's POINT0 line and `paperFill` records (side, amount and bar) and the final public data; used by the evaluation for B and by the runner after a restart |

The caller supplies `bars` and `fundingRows`: the runner from the reader, the evaluation from the repository's loaders.

**The field allowlist.** Each kind has exactly the fields above, with exact types and enums. `append` rejects a record
with a missing or extra key, a non-finite number, or a string outside its enum or pattern. No kind stores free text, so
no path, host name or message can enter. A unit test appends a record of each kind with one extra key and with a key
named like an account field (`username`, `email`, `account_id`, `client_id`, `api_key`, `token`) and requires every
one to fail; it also appends `/home/x`, `~/s`, `C:\x` and `host.example.ts.net` as an `attemptId` and as every
string field and requires a failure. The ledger can hold no account identity, because the runner has no account and no
key; the allowlist states it anyway, so that the committed ledger can never carry one. The row fields inside
`fundingRows` keep the names `time_ms` and `interest_1h`, which the frozen `signal` reads; every other field is
camelCase.

**What the evaluation reads.** The ledger (after `verifyChain()`), through `records(kind)`, and the public data that
`scripts/data/fetch-deribit-history.js` downloaded, through the repository's loaders under the guard purpose
`forward`. It does not call the reader and does not use the network. It takes from the ledger the decisions' inputs and
outputs, the fills' side, amount and bar, and the snapshots; it **recomputes** every fill price, fee and funding amount
(B, section 2) and compares them with the ledger (E3).

**Daily snapshot and commit.** The result PR commits the ledger, the result and the report. The ledger holds only the
fields above; nothing in it is an account, a key, a token or a path.

**Recorded as built (errata 6, cosmetic).**

- A record's `atMs` is the host clock plus the offset to the exchange clock, rounded to the millisecond, taken when the
  record is appended (`scripts/forward/carry-paper-loop.js:235-241`).
- `CARRY_FWD_POINT0` and the POINT0 line accept `.000Z` as well as `Z`; the ledger requires the string to equal
  `point0Ms` (`scripts/forward/carry-paper-checks.js:28`, `src/forward/ledger.js:85`).
- A decision's `fundingRows` holds at most 400 rows (`ledger.js:108`).
- The runner config also holds `attemptId`, `instrument` and `version` (`scripts/forward/carry-paper.config.json`).
- The fee rate, the slippage ticks and the tick are constants of the paper-account module, held equal to the frozen
  config by a parity test, not read from it while the runner runs (`src/forward/paperaccount.js:20-23`).
- `minuteBar(ms)` returns null for an absent bar and for a bar whose open or close is not a positive finite number
  (`publicreader.js:427-437`). The reader object also exposes `rpc`, the call the three reads use (`publicreader.js:440`).
- Section 7's sentences take their words from `verdictOf`: the reason of "Incomplete" is the stop cause when the
  criteria were computed and the evaluation's own text when they could not be, the limit of "Stopped by a risk limit" is
  the cause without `operator:`, and the market-path sentence names only USD when the drawdown failed in both currencies
  (`src/forward/evaluate.js:580-609`). The result splits B by state (`daysShort`, `daysFlat`); C has no state split
  (`evaluate.js:713-718`).

### 5.4 Issue #72's test-network checklist

Most items on #72's checklist test the zone engine's bracket logic: stops, targets, resting entries and trail edits,
and the order path on the test network. The paper runner places no order, holds no stop and subscribes to nothing. So
this test neither needs nor closes any of them. They stay on #72 for the zone engine's own test-network stage.

| Item | Status (2026-12-05) | For this test |
|---|---|---|
| #313 live order rejections, including asynchronous ones, in the run output | open | **No longer needed before the start** (PR #335 made it a blocker for the test-network runner). No order is sent, so there is nothing to reject. Stays open on #72 |
| #331 subscribe alert consistency and recovery | open | Not needed: the runner polls public data and subscribes to nothing |
| #156 unknown order type rejected | closed | Not exercised: no order |
| #168 clock-jump halt | closed | Covers the engine, not this runner. Replaced here by the 5-second exchange-clock check of section 1.4 |
| #152, #169, #289 position cache and unknown size | closed | Not exercised: the position is the paper account's, rebuilt from the ledger |
| #151, #252, #326 stop edits and their escalation and backoff | #326 open | Not exercised (carry places no stop). Stays on #72 |
| #153, #277, #330 resting and orphaned entries, restart sweep | #330 open | Not exercised (no resting order). The runner's own restart check is E4 and OF3. Stays on #72 |
| #316 risk-state currency, #325 multi-position sizing | open | Not applicable: BTC only, one instrument |
| #317 failed-subscribe alert with debug off | closed | Not exercised: the runner subscribes to nothing |

## 6. Operations

- **Where.** The operator's always-on Linux host, as the systemd user unit `carry-fwd-paper.service` running the
  forward frozen commit from a dedicated clean checkout, with lingering enabled so it survives logout (as in
  preregistration.md, section 9). The host name and paths are in the private runbook, not here. The unit needs outbound
  access to `www.deribit.com` only, and needs no exchange key and no secret of its own.
- **Restart behaviour.** `Restart=on-failure`, `RestartSec=60`, at most 5 starts an hour, then the unit stays failed.
  At every start the runner checks, in this order: the commit and config hashes (OF4; the clean-tree check is the unit's `ExecStartPre=`, section 3.3), `package-lock.json`'s sha256 against the config's (OF4), the kill-switch path (`TRADING_KILL_SWITCH_FILE` must be absolute and equal the config's path after normalising, otherwise the start is refused with exit 1, not stopped; skipped with `--scratch-state`; errata 6, O13; `scripts/forward/carry-paper.js:533-563`), `CARRY_FWD_POINT0`, the public
  host (the config's host must equal the string `www.deribit.com` exactly, otherwise it refuses to start, before any
  read; a lookalike or `test.deribit.com` is refused), the exchange clock (within 5 s), the ledger (created at the first start, otherwise opened with its hash chain
  verified, section 5.3), and the paper account rebuilt from the ledger against its last snapshot (E4, OF3). Then it waits for the next 08:00
  point. A start between 08:00:05 and 08:01:50 with no decision for that day in the ledger makes it (the delay of errata 4 applies only to a try that is already in a request, not to a fresh start). A later start records the
  day as missed, as a `read-failed` alert. A day already recorded as `read-failed` stays missed after a restart, even inside its window (ruling c; `scripts/forward/carry-paper-loop.js:869-880`). A restart before point 0, or after point 0 but before the first snapshot, writes no `restart` snapshot and no `restart` alert, because there is nothing to rebuild (O14; `carry-paper-loop.js:827-836`). A trade decision of the same day that has no fill is completed by the same fill read until 08:30
  (section 1.5), so a restart in that window does no harm. After a host reboot the unit starts with no login session (lingering). The runner exits with code 0
  after any stop of its own (a risk limit, an operational failure, the end of the test) and when the kill-switch file
  or a `stopped` record exists at start, so `Restart=on-failure` never restarts a stopped test. A kill-switch file at
  a start with no ledger writes nothing (an `ALERT` line only, no ledger created); with a ledger that holds no
  `stopped` record it follows section 3.1: before point 0 it writes `stopped` with the file's cause, and at or after
  point 0 it runs the section 3.2 stop procedure first (errata 2, #366). A failed `ExecStartPre=`
  clean-tree check (dirty tree, or git itself failing; the exact command is in section 3.3) is not a runner exit at
  all: the runner never runs (section 3.3).
- **Runner constants, held in the hashed config** (section 5.1) and so fixed for the attempt: the restart-read
  deadline is 300 s, after which the runner exits 1 with no write (so `Restart=on-failure` starts it again); so does a read error that is not retriable, or data that cannot rebuild the account, at once, and a kill-switch file is then left to the next start (section 3.2). The
  restart read is the read of the funding rows and 1-minute bars that the rebuild needs; it follows the retry rule of
  section 1.5, every failure counts toward the 300 s, and the 300 s run from the start's first try. If repeated exits
  reach the start limit above, the unit stays failed, the liveness watcher reports it, and the operator resets it with
  `systemctl --user reset-failed carry-fwd-paper.service` and starts it; the
  restart snapshot's `pointMs` is null; peaks update only on daily and end snapshots; and a missed day caused by a late
  start is logged as a `read-failed` alert.
- **Alerting.** One `ALERT | carry-fwd | <what> | <next action>` line on standard error for each risk limit, operational
  failure, missed or skipped day, failed read, reconcile difference and restart. One `STATUS` line a day after the
  decision: state, the paper account's equity in BTC, the action. Both are built from allowlisted fields only, and
  both go to the unit's journal. There is no paging and no channel post. Once an hour the watcher appends the `ALERT`
  and `STATUS` lines of the runner's and its own journals to its journal archive file (next bullet). The operator reads
  the `ALERT` lines once a day, from the journal or from that file.
- **Liveness watcher.** A separate timer, `carry-fwd-watch.timer` (section 9, item 8), that does not depend on the
  runner. It runs at minute 15 of every hour (`OnCalendar=*-*-* *:15:00 UTC`, `Persistent=true`). It checks that the unit is active; and, only at or after the POINT0 time read from the
  ledger's first line, that after 08:20 the ledger holds today's `decision` record and that its newest `decision` or
  `snapshot` record is under 25 hours old. Before the POINT0 time it checks the unit only, so a ledger that holds only
  its POINT0 line never alerts on age or on a missing decision. If any check fails it writes one
  `ALERT` line to its own journal, once per distinct failure per UTC day. **It posts nowhere** (decision on #340,
  errata 5): no channel, no alert helper, no credential, no `LoadCredential=` and no network address family. It writes
  three files, all in its own status folder, which is the only path its unit may write: the **status file**
  (`CARRY_FWD_WATCH_STATUS`, rewritten on every run, and holding the journal cursor as `journal_cursor`), the small
  dedup record `<status file>.alerts.json`, and the **journal archive** `journal-archive.log`, in the same folder as the
  status file (errata 6; `scripts/forward/carry-watch.js:97`, `:733`). Once an hour the watcher appends to the archive
  the lines of the journal of the runner's unit **and of its own unit** whose message starts with
  `ALERT | carry-fwd |`, `ALERT | carry-fwd-watch |` or `STATUS` (`:107`): the runner's `ALERT` and `STATUS` lines and
  the watcher's own `ALERT` lines (O11, PR #386). One `journalctl --user -u <runner unit> -u <watcher unit>
  --output=json` call reads both journals, so one cursor covers both (`:631-635`); on a persistent per-user journal it
  needs no group, and the unit README says what to do where it does. Each archived line is `<journal time, ISO UTC> |
  <message>`, with line breaks turned into spaces, other control characters into `?`, and a limit of 4,096 characters
  a line. The file is created at the first line to archive, with mode 0600. **The cursor** is the journald cursor of the
  newest entry read, kept in the status file as `journal_cursor`; there is no overlap, because a read starts from that
  entry and drops it when it comes back first. With no cursor, the first read looks back 8 days (`:102`) and writes no
  GAP line. The lines are appended and flushed first and the cursor is written afterwards with the status file, so a
  crash between the two repeats lines and loses none: the guarantee is **no line lost, repeats possible**, and each
  archived line carries its journal time so that a reader drops a repeat. If the cursor is no longer valid (rotated
  away), the run first appends one `GAP | <now> | journal cursor lost, restarted from <time>` line, raises one
  `ALERT | carry-fwd-watch | journal-archive: the journal cursor is gone ...` line, and restarts from the time inside the
  cursor, or 8 days back. **The cap:** the archive is limited to 16 MiB (`:99`) and is never truncated; at the cap the
  run appends nothing, keeps the cursor, raises one `ALERT` line and exits 0, and the operator moves the file aside by
  hand. A failed append keeps the cursor, raises an `ALERT` line, still writes the status file and the dedup record,
  and exits 1; a failed `journalctl` keeps the cursor, raises an `ALERT` line and exits 0 (`:770-787`, `:924`). The
  archive is kept up to date after the watcher has stood down, although a stood-down watcher raises no `ALERT` line.
  The coordinator's daily pass reads
  the status file and reports any stop to the owner, checking `checked_at` first: a missing file, or a `checked_at`
  more than 2 hours old, means the watcher is dead. Nobody is paged. The watcher runs in its own unit with the same
  sandbox directives as the runner's (section 9, item 7) except those that item 7 lists for it, the ledger folder
  bound read-only (`ReadOnlyPaths=`), and `AF_UNIX` as its only address family, because `systemctl --user` talks to the
  user manager over a unix socket. A unit that hit its restart limit, or died, is found within about an hour this way,
  not after two missed days. **Standing down:** the watcher stands down only when the ledger holds a `stopped` record
  **and** the position after the stop is 0 (`stood_down: true`). A stop that left a position open keeps alerting
  (`stopped-position-open`), because the evaluation must close that position (section 3.4). It reads only the ledger
  and the unit's state (and, for the archive, the journals), and holds no exchange key and no secret. It shares the
  runner's host, so a lost host silences both; that limit is accepted for a paper test, and the operator's daily read
  of the status file is the backstop.
- **Package upgrades are an accepted risk** (errata 5). The host's packages (node, git, systemd, libraries, the kernel)
  may be upgraded while the test runs. No root hold, pin or freeze is placed on any package. An upgrade that stops or
  breaks the runner shows in the status file as `unit_active: false` with an `inactive_reason` (any value other than `stopped-by-runner`, which is a stop recorded in the ledger: `failed`,
  `start-limit-hit`, `start-condition-failed`, `stopped-by-operator`, `not-loaded` or `unknown`). For every value the
  reader first reads the runner's journal, and then follows the unit README's recovery steps only while the ledger
  holds no `stopped` record and the journal shows no OF2 or OF3 stop. A missed day is handled by OF1, as for any other
  cause.
- **No exchange key.** The runner, the reader and the watcher hold no exchange API key, and no 1Password item, key
  file or `EnvironmentFile=` for one exists for this test (decision O3 is removed, section 8). A key variable in the
  environment is not read.
- **Who may stop it:** section 3.4.
- **Pre-start checks**, run on the forward frozen commit before the freeze PR opens, each recorded with its evidence
  in the freeze block. Most checks use the runner's read-only mode,
  `node scripts/forward/carry-paper.js --preflight` (section 9, item 2). It runs every start check of "Restart
  behaviour" above, then reads the public data (server time, the funding rows, the last 1-minute bars), prints each
  result, and exits. It sends nothing, never records a decision, and writes nothing to the attempt's state folder.
  With `--scratch-state <empty folder outside the checkout>` it uses that folder, and a kill-switch path inside it, in place of the
  config's, for that run only. `--scratch-state` is the only permitted difference from the hashed config, and **with
  it the runner never records a decision, in any mode**. The watcher check needs a running unit, which the
  real attempt cannot have before `CARRY_FWD_POINT0` exists. They run on a **rehearsal unit**: a copy of
  `carry-fwd-paper.service` whose `ExecStart` adds `--scratch-state <empty scratch folder>` (which also moves the
  kill-switch path into that folder), with a throwaway valid `CARRY_FWD_POINT0` at least 7 days after the day of the check (and so on or after 2026-12-09
  08:00 UTC), so that the watcher's decision check never applies to it.
  Because of `--scratch-state` it records no decision even past that time; it only starts, runs its start checks,
  reads public data and waits. It is stopped and removed after the watcher check. The checks, in this order:
  - reproduction (section 5.1): `node --max-old-space-size=12000 scripts/forward/carry-evaluate.js --reproduce`. It
    makes no network call. It needs the research-period data that `g2-carry.run.json` names (`data.manifest` and
    `fundingHistory`), fetched earlier on the host and kept out of the repository (`/data/` is ignored) with
    `npm run fetch:deribit -- --instrument BTC-PERPETUAL --to 2025-12-01` ([data.md](../data.md)); the fetch is an offline
    step that runs before the freeze, on a host with memory for the 12,000 MB heap of section 4.3;
  - public data: `--preflight` reads server time, at least 90% of the last 168 hourly funding rows and the last
    1-minute bar, and prints them;
  - point 0: `--preflight --scratch-state <dir>` is refused with `CARRY_FWD_POINT0` unset, not exactly 08:00:00 UTC
    (08:30), before 2026-12-09T08:00:00Z (2026-12-08) or not an ISO time; with a valid value on or after 2026-12-09
    08:00 UTC it is accepted and writes that value as the first line of the scratch ledger; a second run with another
    valid value on the same scratch folder is refused;
  - host: `--preflight` on a copy of the config whose host is `test.deribit.com`, and one for each of these lookalikes:
    `www.deribit.com.example`, `www.deribit.com.`, `WWW.DERIBIT.COM`, `www.deribit.com:443` and `www.deribit.com@x`, each
    with `CARRY_FWD_CONFIG_SHA256` set to that copy's hash so that only the host
    check can refuse it, is refused before any read;
  - frozen state: `--preflight` with a wrong `CARRY_FWD_EXPECTED_COMMIT`, then a wrong `CARRY_FWD_CONFIG_SHA256`, is
    refused each time;
  - kill switch: `--preflight --scratch-state <dir>` with the scratch kill-switch file present reports it and exits 0;
  - reboot (a static check; **the host is never rebooted for this test**, because it runs other live services; errata
    5). Each command has one pass output. (a) Enablement, in two parts. For the runner unit (`default.target`):
    `systemctl --user cat carry-fwd-paper.service` shows `WantedBy=default.target` under `[Install]`. For the watcher
    timer (`timers.target`; the watcher service has no `[Install]` section and runs only from the timer):
    `systemctl --user cat carry-fwd-watch.timer` shows `WantedBy=timers.target`, and `systemctl --user is-enabled
    carry-fwd-watch.timer` prints `enabled`; the timer is disabled until the watcher check below enables it, so this
    command is run during the watcher check, after the timer is enabled, and not at this point of the list. The rehearsal unit is
    enabled for this check (`systemctl --user enable carry-fwd-rehearsal.service`, without `--now` if it already runs)
    and `systemctl --user is-enabled carry-fwd-rehearsal.service` prints `enabled`; it is disabled and removed
    with the rehearsal. The real runner unit is enabled only at the start (below). (b) Lingering:
    `loginctl show-user <user> -p Linger` prints `Linger=yes`. (c) Boot-failing conditions, checked on the private
    copies with the placeholders replaced: `grep -nE '^(Condition|Assert)' <the unit and timer files>` prints nothing
    (the real start conditions are the runner unit's two `ExecStartPre=` lines, a plain clone and a clean checkout:
    a failed one at a boot shows as `start-condition-failed`, and `git -C <CHECKOUT> status --porcelain` printing
    nothing is the check of the second);
    every folder named in `BindPaths=`, `BindReadOnlyPaths=`, `ReadWritePaths=` and `ReadOnlyPaths=` exists
    (`test -d <folder>` for each; for the watcher's `%t/systemd`, which is the user manager's runtime folder and not a
    placeholder, `test -d "${XDG_RUNTIME_DIR}/systemd"`); `systemd-analyze --user verify <unit files>` prints nothing except the notice that
    `network-online.target` does not exist in a user manager (the units name it and it has no effect there); and the
    user journal is persistent (`test -d /var/log/journal`). This static check does **not** rule out the boot
    network race of the unit README (a start at boot can use up the 5 starts an hour before the network is up): that
    is an accepted risk, shown by the watcher as `failed` or `start-limit-hit`, and answered with the README's
    "Recovery after start-limit-hit". After the real unit and the timer are enabled at the start, the operator
    records, with the start evidence, `systemctl --user is-enabled carry-fwd-paper.service carry-fwd-watch.timer`
    printing `enabled` twice and `loginctl show-user <user> -p Linger` printing `Linger=yes` again. A real reboot
    during the test is covered by the watcher's first run after the boot (the timer has `Persistent=true`, so it runs a
    missed check at once, or at the next quarter past): it writes `unit_active: false` and the `inactive_reason` if the
    runner did not come back. The watcher writes one `ALERT` line per distinct failure per UTC day, and a failure is the check plus its
    `inactive_reason`. So the first run's `unit-inactive` line is the only one with that reason that day, and it may be
    the runner still starting; if the reason changes at a later run (for example `unknown`, then `start-limit-hit`),
    that is a new failure and writes one more line. The second run after
    the boot is judged from the status file: `unit_active: false` with `failing_checks` holding `unit-inactive` (and
    the `inactive_reason`) means the runner did not come back, and `unit_active: true` clears it. The coordinator's
    daily pass reads the status file within 24 hours of the boot and, only when the ledger holds no `stopped` record
    and the journal shows no OF2 or OF3 stop, follows the README's "Recovery after start-limit-hit";
  - watcher (rehearsal unit): the watcher reads the unit name, the ledger path and the status file path from its own
    environment, `CARRY_FWD_WATCH_UNIT`, `CARRY_FWD_WATCH_LEDGER` and `CARRY_FWD_WATCH_STATUS` (an absolute path in the
    watcher's status folder), and `CARRY_FWD_WATCH_SELF_UNIT` (its own unit name, `%n`, so that it archives its own
    lines), set in a drop-in of `carry-fwd-watch.service`. After `systemctl --user daemon-reload`, the operator runs
    `systemctl --user enable --now carry-fwd-watch.timer` (the unit README's step 4 does the same; its step 1 says not
    to enable the timer before that step, and the order here is the same), and `systemctl --user is-enabled
    carry-fwd-watch.timer` prints `enabled`: this is the timer expectation of the reboot check above, run at this
    point. With the variables set to the rehearsal unit, its scratch ledger and a status file of its own, `systemctl --user stop` of the rehearsal unit makes the watcher's
    next run write one `ALERT` line to its journal and set its status file to `unit_active: false`,
    `inactive_reason: "stopped-by-operator"` and `failing_checks: ["unit-inactive"]`, within about an hour, and
    `journal-archive.log` holds that `unit-inactive` line after the run that follows (the watcher archives its own
    `ALERT` lines on its next run; errata 6, O11), so this check can pass. The unit README's steps 4 and 5 give the archive
    checks in full: `journal_cursor` is not null, no `ALERT` names `journal-archive`, and `journal-archive.log` has mode
    0600 and holds the probe `ALERT` line that the README adds to the rehearsal unit only. While the rehearsal unit runs, the watcher's
    journal must first show a run with no alert and its status file `unit_active: true` (the age check counts from the POINT0 time, section 6), so a watcher that always
    alerts fails the check (the scratch ledger holds no `stopped` record, so the
    watcher does not stand down). Then the rehearsal unit, its scratch folder and the rehearsal's status file, `.alerts.json` dedup record and `journal-archive.log` are removed, the drop-in is set back
    to `carry-fwd-paper.service` and the attempt's ledger folder, and `carry-fwd-watch.timer` is disabled until the
    real unit starts, so it never alerts on the empty real ledger; `systemctl --user cat carry-fwd-watch.service`
    shows the restored values;
  - state folder, the **last** check on the real attempt: `--preflight` without `--scratch-state` is refused if the
    attempt's state folder is not empty or its kill-switch path exists (this is what makes a new attempt start clean,
    section 3.3). It is run before the freeze PR opens with a throwaway valid `CARRY_FWD_POINT0` set in the shell only,
    never in the unit, and writes nothing; it is repeated with the real value once the freeze PR has merged, and that repeat is recorded as a comment on the freeze PR. No earlier
    check writes to that folder, so it is still empty when the real unit first starts. After the freeze PR merges,
    the operator sets `CARRY_FWD_POINT0`, starts the real unit, and enables `carry-fwd-watch.timer`. At point 0 the
    runner itself repeats the start check of the paper account (a ledger that holds only its POINT0 line, no position,
    equity exactly 1 BTC) before its first decision, and stops as OF5 if it fails;
  - for an attempt after the first, every check above is repeated.

  Removed from PR #335's list: the account check against the exchange, the smoke check on the smoke subaccount, and the
  test-network host check.

## 7. The verdict table

Taken in this order; the first row that applies is the result.

| Result | When |
|---|---|
| **Stopped by a risk limit** | The `stopped` cause is `RL1`, `RL2`, `RL4` or `RL5`, or `operator:RL<n>` |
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
| Passes | "The funding-carry strategy passed its forward paper test on Deribit's main-market public data. Over `<n>` days from `<start>` to `<end>` the runner made every decision of the frozen rule. The paper account, at main-market prices, funding and the frozen fees, returned `<b_usd>`% in USD and `<b_btc>`% in BTC, against `<c_usd>`% and `<c_btc>`% for the backtest over the same days. Its income net of every cost was `<f4>` USD. Its largest drawdown was `<dd_usd>`% in USD and `<dd_btc>`% in BTC. No order was sent. This shows the runner implemented the rule and, on unseen data, the rule's income, as modelled from the published hourly rates, covered its costs. One window of `<k>` entries cannot show an edge, and the agreement with the backtest checks the runner, not carry's economics. It is a reason for the owner to decide on a test-network order check and on live trading, not a decision to trade live." |
| Fails on market path | "The funding-carry strategy's forward paper test failed its drawdown limit on BTC's price path: the account fell `<dd>`% in `<currency>`, and the frozen rule replayed on the same data fell `<c_dd>`%. The runner and the rule behaved as specified. Live trading is not proposed." |
| Fails | "The funding-carry strategy failed its forward paper test (`<failed criteria with values>`). Live trading is not proposed." |
| Fails execution | "The paper carry runner failed its checks (`<failed checks>`). The strategy was not tested; live trading is not proposed." |
| Too few to tell | "The funding-carry strategy's forward paper test had too few trades to tell: no completed round trip and no entry at least 14 days before the end (`<k>` entries in `<n>` days). Live trading is not proposed." |
| Stopped by a risk limit | "The funding-carry strategy's forward paper test was stopped by a risk limit (`<limit>`, `<value>`, `<time>`). Live trading is not proposed." |
| Incomplete | "The funding-carry strategy's forward paper test did not finish (`<reason>`): no verdict." |

Every row prints B, C and the hedged-day series below the sentence. Those figures cannot change the sentence.

**After the verdict.** A pass creates one decision request for the owner: whether to run the short test-network order
check that the owner's decision of 2026-12-05 (approval id `ruling-279-2026-12-05`) adds after a pass, and then
whether, when and at what size to trade live. It never turns live trading on. The live gate
(`src/engine/livegate.js`) still needs both of its settings for any host other than the test network, and nothing in
this repository sets them. A fail, a "too few" or an "incomplete" is reported in the same words and with the same
prominence. Testing carry again needs a new pre-registration.

## 8. Decisions for the owner before the start

| # | Decision | Status | Why |
|---|---|---|---|
| O1 | Which version runs | **Decided 2026-12-05 by the owner:** the paper test of this amendment, approval id `ruling-279-2026-12-05` (PR #335's option 4, section 1.3) | The test network's funding is not the main market's (hourly correlation 0.054); judging an account there would measure it |
| O2 | One approval id for the single post-test read of main-market data over the window (section 4.3), and the guard purpose `forward` that reads only at or after 2026-12-01 08:00 UTC | **Decided:** `ruling-279-2026-12-05`, recorded in the freeze block | Fixing it before the test means the read cannot be chosen after the results are seen |
| O3 | *Removed (paper mode).* The dedicated test-network subaccount, its key, the smoke subaccount and its key, the 1Password item and the `EnvironmentFile=` | Removed | The paper test holds no account and no key |

## 9. What must be built before the start

Each item is its own reviewed PR. Sizes: S under a day, M one to two days, L three days or more. The runner build makes the
runner and what runs it; the data build makes the reader, the ledger, the guard purpose and the evaluation (section 5.3).

| # | Item | Build | Size | Depends on |
|---|---|---|---|---|
| 1 | Main-market public data reader (section 5.3; merged as PR #347, `src/forward/publicreader.js`): server time, funding rows and 1-minute bars (open and close, single and range) from `public/get_time`, `public/get_funding_rate_history` and `public/get_tradingview_chart_data` only; no credentials; a test that it cannot send a `private/` method or any method outside its allowlist | data | S | |
| 2 | Paper runner `scripts/forward/carry-paper.js` (#338): the clock, timings and fixed retries of sections 1.4 and 1.5, calling the frozen functions, imported and not copied, with a parity test (on recorded inputs its decisions equal `CarryStrategy`'s); `CARRY_FWD_POINT0`, `CARRY_FWD_EXPECTED_COMMIT` and `CARRY_FWD_CONFIG_SHA256`; the read-only `--preflight` mode; the `--scratch-state <dir>` flag in both preflight and unit mode (section 6); the paper account check at point 0; it constructs no private client, calls no `private/` method, reads no key variable and calls no host but exactly `www.deribit.com`. A test shows that the transitive `require` graph of `scripts/forward/carry-paper.js` excludes `src/app.js`, `src/deribit.js`, `deribit-v2-ws-gitchrisqueen` and `src/engine/livegate.js`, and that the runner reads no `process.env` key that matches `/KEY|SECRET|TOKEN/i`. Another test shows that with `--scratch-state` the runner records no decision in any mode | runner | L | 1, 3 |
| 3 | Ledger and snapshots (section 5.3; merged as PRs #348 and #357, `src/forward/ledger.js`, and PR #350, `src/forward/paperaccount.js`): hash-chained JSON Lines with `createLedger`, `openLedger` and the `append`, `firstLine`, `last`, `verifyChain` and `records` calls, an allowlist per kind with a test that fails on any other key, and the **paper-account module** of section 1.5 (fills, fees, funding, equity as one pure function of the ledger and the public data) that the runner and the evaluation both call | data | M | |
| 4 | Risk limits RL1, RL2, RL4 and RL5, the kill-switch check and the stop procedure with its paper stop fill, operational checks OF1 to OF6, `ALERT` and `STATUS` lines | runner | M | 2, 3 |
| 5 | Holdout guard purpose `forward` (#337, merged as PR #341, `01f5bf2`): one call per approval id, ranges only at or after 2026-12-01 08:00 UTC, logged in `eval/holdout-access.jsonl`; as amended by PR #355 it reads the freeze block of section 10, caps every approval id at 64 characters and holds `eval/holdout-access.jsonl.lock` while it reads, decides and appends | data | S | |
| 6 | Evaluation command `scripts/forward/carry-evaluate.js` (section 4.3): C through `run.js`, B from the ledger with the paper-account module, F1 to F5, E1 to E4, the verdict row; and its `--reproduce` mode for the reproduction check of section 5.1 (runs `g2-carry.run.json` on the research period, from the data named in section 6, and compares fills and the hedged-day series with the committed G2 outputs; no network) | data | L | 3, 5 |
| 7 | The unit and runbook: a public template of `carry-fwd-paper.service` with systemd sandboxing, for the runner's unit, the watcher's unit and the rehearsal unit alike (except that the watcher's ledger folder is `ReadOnlyPaths=`) (`NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=tmpfs` with only the checkout bound read-only and the state folder bound read-write, `PrivateTmp`, `ReadWritePaths=` the state folder only, `RestrictAddressFamilies=AF_INET AF_INET6`, `SystemCallFilter=@system-service`, `SystemCallArchitectures=native` and an `UnsetEnvironment=` of the proxy, TLS and `NODE_OPTIONS` variables that section 5.3 names (errata 6, O12); no `CapabilityBoundingSet=`, not even an empty one, because it fails the start with exit status 218 in a user manager and `NoNewPrivileges` leaves the process nothing to drop) running from a dedicated checkout that the unit cannot write to, and a lockfile install with `npm ci --ignore-scripts`; the private runbook names the host, paths, and the install, start, stop and removal commands. Neither unit has a secret. The watcher's unit differs from that sandbox in five ways, as the merged `carry-fwd-watch.service` has them: `RestrictAddressFamilies=AF_UNIX` instead of `AF_INET AF_INET6`; `ReadWritePaths=` and `BindPaths=` its own status folder, not the state folder; the state folder `ReadOnlyPaths=` and `BindReadOnlyPaths=`; the user manager's runtime folder `%t/systemd` bound read-only; and `UnsetEnvironment=NODE_OPTIONS` only, not the runner's longer list of proxy and TLS variables. The watcher's unit is also `Type=oneshot` with `TimeoutStartSec=120`, started by the timer, with no `Restart=` and no `[Install]` section (errata 6, O12) | runner | S | 2 |
| 8 | Liveness watcher `carry-fwd-watch.timer` and its script (section 6), reading `CARRY_FWD_WATCH_UNIT`, `CARRY_FWD_WATCH_LEDGER`, `CARRY_FWD_WATCH_STATUS` and `CARRY_FWD_WATCH_SELF_UNIT` from a drop-in; holds no exchange key and no secret; posts nowhere; writes a status file and its `.alerts.json` dedup record and, once an hour, appends the runner's `ALERT` and `STATUS` lines and its own `ALERT` lines to the journal archive `journal-archive.log` in its status folder (PR #378, extended by PR #386; section 6), in its own sandboxed unit | runner | S | 3, 7 |

Removed from PR #335's list: the flatten command (old item 9) and #313 (old item 10, order rejections; open and not
needed because no order is sent, section 5.4). #313 and #338 were open on 2026-12-05.

Then the pre-start checks of section 6 on the forward frozen commit, the freeze PR (section 10), and point 0.

## 10. Freeze

Filled by the forward freeze PR, before the first decision. That PR changes nothing but the lines between the markers.

The holdout guard reads this block (`src/backtest/holdout.js:366-420`, as merged in PR #355), so its format is fixed:

- The approval-id line is exactly ``- Forward-read approval id (O2): `ruling-279-2026-12-05` ``, with no indent and no
  trailing space. An id is 1 to 64 characters: the first a letter or digit, the rest letters, digits, `.`, `_` or `-`. No other line inside the block may
  mention the approval id.
- The block needs exactly one line `- Forward frozen commit: <40 hex>`; backticks around the hash are optional. The
  freeze PR fills the 40 characters.
- While any line in the block says that it is not yet filled, every forward read is refused (`FORWARD_NOT_FROZEN`). The
  freeze PR deletes that header line.
- Each of the two marker lines appears exactly once in the whole document, alone on its line. This document therefore
  never repeats a marker anywhere else.
- **A comment or a fence inside the block invalidates it** (errata 6, O10). A line inside the block that contains an
  HTML comment opener or closer (the characters `<!--` or `-->`), or that starts with a code fence, makes the block
  invalid, and every forward read is then refused with `FORWARD_FREEZE_INVALID` (`src/backtest/holdout.js:387-420`). The
  freeze author writes plain lines only. The rule on the approval id is also wider than the bullet above says: no other
  line inside the block may contain the phrase "Forward-read approval id", in any letter case, in another format.
- **The refusal codes** (`holdout.js:433-479`): `FORWARD_NOT_FROZEN` when a line of the block says it is not yet filled
  (checked before the comment rule); `FORWARD_FREEZE_INVALID` for wrong markers, a comment or a fence, no approval id or
  one listed twice, a malformed approval-id line, or not exactly one commit line; and `APPROVAL_NOT_LISTED` when the id
  given to the read is not one the block lists. Each is logged as a refused call and spends nothing.
- Approval ids for every purpose are capped at 64 characters. A go/no-go or forward call holds
  `eval/holdout-access.jsonl.lock` while it reads, decides and appends (`holdout.js:81-110`, `:353-364`).

<!-- forward-freeze:start -->
- Owner's decision under O1: the paper test (section 8, O1)
- Forward frozen commit: 5c562047afa511055371c97f47c8a1905d10e4f8
- The forward frozen commit is the merge of PR #399. It was `origin/master` (`git fetch origin; git rev-parse origin/master`) when the pre-start checks began (2026-12-07T21:26:03Z), this PR's branch was created from `origin/master` at it (2026-12-07T21:22:47Z, the branch reflog), and `git rev-parse origin/master` still returned it at 2026-12-07T22:05:16Z, after the PR opened.
- The runner's dedicated clone stays checked out at 5c562047afa511055371c97f47c8a1905d10e4f8 for the whole attempt, and is never moved to master or to this PR's merge commit (OF4 would refuse it). The unit's `CARRY_FWD_EXPECTED_COMMIT` is the forward frozen commit above, and its `CARRY_FWD_CONFIG_SHA256` is the runner config's sha256 below.
- Merge commits of section 9 items 1 to 8 (from `gh pr view <n> --json mergeCommit`; each is an ancestor of the forward frozen commit, `git merge-base --is-ancestor`):
  - item 1, public data reader: PR #347 `605c5c6b1453fb179eb1e097f340b1192e03303b`
  - item 2, paper runner: PR #359 `decebc49454b8dfff09196d17174eb49d6ce3950`
  - item 3, ledger and paper-account module: PR #348 `afa65cbd3d9c34bc4eab70c147a3f7fd9f7082d4`, PR #357 `d6d1ec730716cadd61f889f6c6c3b38be07d4654`, PR #350 `1505459f8837e8b62a8d3baebed3a0927969bbe1`
  - item 4, risk limits, kill switch, stop procedure, OF1 to OF6: PR #374 `1a057168f138b2cd0e2f8bb210758f88bf246bf3`
  - item 5, guard purpose `forward`: PR #341 `01f5bf2b26a0d842e09635f143473d3b6ac5b70a`, amended by PR #355 `b9ca33b393e8acd8581c719b904d2c4ec603eab7`
  - item 6, evaluation command: PR #354 `4ff5e685750d9c33bae6d7853749d3aca1ed74cd` (part 1), PR #362 `2913108ecb91a0230c49dbd323a78f01b2963b7c` (`--reproduce`)
  - item 7, unit templates (the runbook is private, outside the repository): PR #349 `3b5f14fbcd6bbf796b518f051b7410b34a47c8c7`, hardened by PR #372 `91a6ec1bfc290fe08afe3777c289b076b0d3d32b`
  - item 8, liveness watcher: PR #349 (as item 7), journal archive PR #378 `010685501658e7a59b8a4b2310f47c88a4bb3893`, extended by PR #386 `d5735d0a13ba6c97bb7032d10508d44c15d1f803`
  - later fixes to these items, all merged before the forward frozen commit: reader PR #364 `a22a96e2214c3f7844ada022f8c8d8ea35f737b6`; runner PR #380 `95cfc963e3a198c35d0a9a95f7637cea752ca185`, PR #382 `00645df26351e1e72574c08c8e10f5818c791ba2`, PR #388 `476fb0a7720452d8f42a2820696327cefa14d5f8`, PR #393 `50d4bead3bca32420d51b55cec449ddeff0a459b`, PR #395 `379cc74a0bb80d0f968622fedf2005eaabb68ee7` (tests only); guard PR #360 `88c7e518b6b1118ae2c6248fb63ec69dc51aea04`, PR #369 `7dcc28415002ed57951371ce3e6d6baaeb0fd64a` (guard and evaluator); evaluator PR #367 `460bbabe9cd32668eea6bcb41fed9e1ef8b482f0`, PR #373 `ac9fe5f0f5de176b1657ce261303fd7b99ce384a`, PR #385 `dea994bf640a252ea714251afea104d482c8eb54`, PR #392 `cda1933e9f81790aab179f588da6d41a88099b3d`, PR #397 `1f5f0629c8a62bcea53601655586e722ceb80e44`
- sha256 of `g2-carry.run.json`, `src/strategies/carry.js`, `src/strategies/tsmom.js` (must equal section 1.1): `ffd3d0c8455586a8d29f78414c323fdf7a1edc9644676fc5ef86c5440d7a3f07`, `7f54ba85f36001fe5343901d841ab9170e15f835bda6bbe433a540f5e1f2968e`, `07994e6e82e200af33bc9b7801d1e8802cfb46df83bf5c765c2fbda717ee5fec`: equal to section 1.1 (`sha256sum` in the dedicated clone at 2026-12-07T21:26:57Z, and `git show 5c56204:<path> | sha256sum` at 2026-12-07T22:05:16Z, same values)
- sha256 of the runner config, and of `package-lock.json` at the forward frozen commit: `scripts/forward/carry-paper.config.json` `7f967f2a9c876db24d786374c0acb92b6dc5e3fa84084934fad87eeab54e74e7`; `package-lock.json` `7eef45f609614ccef54ebd0c446681ef24209f6e6a6650eac97fece3f535948c`, equal to the config's `packageLockSha256` (same two commands)
- Starting paper equity: 1 BTC, the frozen config's `startingEquityBTC` (fixed in section 1.1; confirm it equals the
  POINT0 line's `startingEquityBtc`): confirmed, `g2-carry.run.json` line 21 is `"startingEquityBTC": 1`, and the POINT0 line the point-0 check wrote to the scratch ledger (2026-12-07T21:40:03Z) holds `"startingEquityBtc":1`; the attempt's own POINT0 line is written at the real unit's first start
- Main-market 7-day signal and the rule's state when this block is written; the fee fields on the main market: signal -0.256170 a year at the decision point 2026-12-07T08:00:00Z (168 of 168 hourly rows, coverage 1.000; the same value from `--preflight` at 2026-12-07T21:39:54Z, 21:40:03Z, 21:40:59Z and 21:51:33Z); the rule's state is flat (no position exists before point 0, and -0.256170 is not above the 0.05 entry threshold); BTC-PERPETUAL from `public/get_instruments` (currency BTC, kind future) on www.deribit.com, no key, read once at 2026-12-07T21:54:47Z by the host clock (the response's `usIn` is 2026-12-07T21:54:39.146Z, 8 s earlier, so the public response may have come from a cache): `maker_commission` 0.00015 and `taker_commission` 0.00035, equal to the frozen `makerFee` 0.00015 and `takerFee` 0.00035 (`g2-carry.run.json` lines 18 and 19)
- Reproduction check of section 5.1 (fills and hedged-day series equal the committed G2 outputs; ledger sha256
  reported): REPRODUCED, exit 0, at the forward frozen commit in the dedicated clone (2026-12-07T21:38:51Z to 21:39:37Z): fills 42 rows, all equal to the committed `fills.json`; hedged-day series 2010 rows, all equal to the committed `judged-daily.json`; ledger sha256 `902ba0b6f26f002dacbd72bc1959b98e55df27e019b830f3a28e5c27658a0f82`, equal to the committed value (reported, not required); 1-minute data manifest sha256 `6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1` and funding file sha256 `9c54643add2e8e78a65fb78c5da68912eb256be52f7cb195dc6e7479eec088d0`, equal to the committed run's. The data was fetched fresh from the main market's public API with `npm run fetch:deribit -- --instrument BTC-PERPETUAL --to 2025-12-01` (started 2026-12-07T21:26:48Z, done by 21:38Z: 3838406 bar rows in 88 month files, 634 gaps all in 2018-08, 57755 funding rows)
- Forward-read approval id (O2): `ruling-279-2026-12-05`
- Pre-start checks of section 6, with their evidence (all in the dedicated clone at the forward frozen commit, on 2026-12-07, times UTC; the point 0 used was the throwaway 2026-12-23T08:00:00Z, set in the shell or the rehearsal unit only):
  - reproduction: 21:38:51Z `node --max-old-space-size=12000 scripts/forward/carry-evaluate.js --reproduce` printed `reproduce: REPRODUCED`, exit 0 (details in the line above); PASS
  - public data: 21:39:54Z `--preflight` on the attempt's empty state folder printed `funding | ok | 168 of 168 rows to 2026-12-07T08:00:00.000Z, coverage 1.000, signal -0.256170` and `bar | ok | open 47511, close 47561.5 at 2026-12-07T21:38:00.000Z`, clock offset 34.5 ms, exit 0; the state folder stayed empty; PASS
  - point 0: 21:40:03Z `--preflight --scratch-state` with 2026-12-23T08:00:00Z printed `ledger | ok | created, scratch state` and wrote that value as the scratch ledger's first line (kind `point0`), exit 0; 21:40:04Z unset, `2026-12-09T08:30:00Z`, `2026-12-08T08:00:00Z` and `not-a-time` each refused with `ALERT | carry-fwd | point 0: ...`, exit 1, and a second valid value `2026-12-24T08:00:00Z` on the same scratch folder refused with `ledger: the POINT0 line differs from the expected value`, exit 1; PASS
  - host: 21:40:39Z to 21:40:40Z `--preflight` on a throwaway copy of the clone, with `CARRY_FWD_CONFIG_SHA256` set to each copy's config hash: `test.deribit.com`, `www.deribit.com.example`, `www.deribit.com.`, `WWW.DERIBIT.COM`, `www.deribit.com:443` and `www.deribit.com@x` each refused with `ALERT | carry-fwd | host: the market host "<host>" must be exactly www.deribit.com`, exit 1, no clock line (before any read); the copy was removed; PASS
  - frozen state: 21:40:50Z a wrong `CARRY_FWD_EXPECTED_COMMIT` (40 zeros) refused with `ALERT | carry-fwd | OF4 commit: ...`, exit 1, then a wrong `CARRY_FWD_CONFIG_SHA256` (64 zeros) refused with `ALERT | carry-fwd | OF4 config sha256: ...`, exit 1; PASS
  - kill switch: 21:40:53Z `--preflight --scratch-state` with the scratch kill-switch file present printed `kill-switch | present | the runner would stop; no ledger is created`, exit 0, and created no ledger; PASS
  - reboot, static: 21:49:32Z `Linger=yes`; `systemctl --user cat` shows `WantedBy=default.target` under `[Install]` for the runner unit and the rehearsal unit; `grep -nE '^(Condition|Assert)'` over the rehearsal unit, the runner unit and the watcher's service and timer printed nothing; `test -d` passed for every bound folder and for `${XDG_RUNTIME_DIR}/systemd`; `systemd-analyze --user verify` printed nothing, rc 0; `/var/log/journal` exists; `is-enabled` printed `enabled-runtime` for the rehearsal unit, and at 21:49:40Z, during the watcher check, `WantedBy=timers.target` and `enabled-runtime` for `carry-fwd-watch.timer`; PASS, with the deviations listed below
  - watcher: 21:49:46Z the first watcher run on the active rehearsal unit raised no `ALERT` and wrote `unit_active: true`, `failing_checks: []` and a non-null `journal_cursor`; 21:49:55Z a one-time untracked file in the clone made the rehearsal unit's clean-tree start check fail, and the watcher wrote `inactive_reason: "start-condition-failed"` with one `unit-inactive` `ALERT` (the file was removed at 21:49:56Z and the unit was active again at 21:50:56Z); 21:51:06Z after `systemctl --user stop` of the rehearsal unit, the next run raised exactly one `ALERT | carry-fwd-watch | unit-inactive: unit carry-fwd-rehearsal.service is not active (stopped-by-operator)` and wrote `unit_active: false`, `inactive_reason: "stopped-by-operator"`, `failing_checks: ["unit-inactive"]`; `journal-archive.log` had mode 0600 and held the rehearsal probe `ALERT` line and the watcher's own start-condition-failed `unit-inactive` line ; 21:51:10Z to 21:51:20Z the rehearsal unit, its drop-in and its files were removed, the drop-in values are back to `carry-fwd-paper.service` and the attempt's ledger, the timer is disabled (`0 timers listed`) and the clone's porcelain status is empty; PASS, except the archive of the stopped-by-operator line (deviation below)
  - state folder, last: 21:40:59Z, and again at 21:51:33Z after the rehearsal, `--preflight` without `--scratch-state` printed `ledger | ok | state folder empty, no kill-switch file: a start would create the ledger`, exit 0, and the state folder stayed empty with no kill-switch file; PASS; it is repeated with the real point 0 after this PR merges, as a comment on this PR
  - sandbox probe (runbook): 21:26:59Z `systemd-run --user` with the runner unit's sandbox directives printed `/usr/bin/git`, `git version 2.43.0`, `v22.23.4` and address lines for www.deribit.com, exit 0; PASS
  - deviation: the reboot check is the static check, and the host was not rebooted (coordinator ruling of 2026-12-05; section 6, errata 5)
  - deviation: the watcher was started on demand with `systemctl --user start carry-fwd-watch.service` for each check run, not left to its minute-15 timer run (the timer was enabled and listed for 22:15 UTC, then disabled with the rehearsal)
  - deviation: the rehearsal unit and its watcher drop-in were placed in the user manager's runtime unit folder, and the rehearsal unit and `carry-fwd-watch.timer` were enabled with `enable --runtime`, not in the persistent user unit folder, so `is-enabled` printed `enabled-runtime` for both where section 6 says `enabled`; no persistent unit file was changed
  - deviation: the watcher's own stopped-by-operator `unit-inactive` line was not seen in `journal-archive.log`; section 6 expects it there after the run that follows the one that wrote it, and the rehearsal was removed before such a run; the watcher's own start-condition-failed `unit-inactive` line, archived by the next run, stands in for it
- Host software when the checks ran: node `v22.23.4`, `git version 2.43.0`, `systemd 255 (255.4-1ubuntu8.19)`
- Attempt id. Point 0 is not filled here: it is the first 08:00 UTC at least 24 hours after this PR merges and not
  before 2026-12-09 08:00 UTC; the operator sets it as `CARRY_FWD_POINT0`, and the runner writes it as the first line
  of the attempt's ledger. A later attempt's freeze PR replaces these lines; the earlier block stays in git history and
  its result:
  - this attempt's id: `carry-paper-a1` (the runner config's `attemptId`)
<!-- forward-freeze:end -->

## Sources

- [evidence.py](forward-test-carry-testnet/evidence.py) and its output
  [evidence.json](forward-test-carry-testnet/evidence.json) (read 2026-12-05 06:49 UTC; unchanged by this amendment).
  They hold the instrument and fee table, a price snapshot, the funding comparison, the 08:00 price moves, and the
  window-length study with its "too few to tell" and drawdown rates. Run from the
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
- The fill model the paper rules copy: [backtest-simbroker.md](../backtest-simbroker.md), `src/backtest/simbroker.js`,
  `src/backtest/historicalconnector.js`, `src/backtest/fundinghistory.js`.
- The pre-registration this amends: PR #335 (`d9eb306`). Live paths no longer used by this test: `src/deribit.js`;
  `src/engine/livegate.js` and [risk-limits.md](../risk-limits.md) (the kill switch) are cited for what they still
  govern.
