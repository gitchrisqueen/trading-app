# Carry shadow: running it on the test network

Issues #405 and #406, part of #401. The carry shadow runs the frozen carry rule on the main market's public funding
and places its orders on one Deribit **test-network** sub-account. It is unjudged: the carry paper test (#72) stays
the only verdict for carry. It tests the order path (placement, fills, refusals, restarts), not the strategy's edge.
It uses test funds only. It makes a few HTTP requests for each decision try (at most 12 tries a day) and for each
order, and its key can reach no host but `test.deribit.com`. The unit template and its README are in [`scripts/testnet/systemd/`](../scripts/testnet/systemd/README.md) (#407).

Code: `scripts/testnet/carry-shadow.js`, `src/testnet/`, and the order log `src/orderlog.js`
([order-log.md](order-log.md)).

## Commands

The script runs from the repository root with plain Node 18 or later (CI uses Node 22; it needs the global `fetch`).
It loads only Node's built-in modules and files under `src/`, so it needs no build and no `npm ci`.

```bash
node scripts/testnet/carry-shadow.js --preflight   # start checks only: no order, no log
node scripts/testnet/carry-shadow.js --dry-run     # decide and log daily at 08:00 UTC: no order
node scripts/testnet/carry-shadow.js --orders      # decide, log and place the day's order on the test network
```

Pass exactly one flag. `--preflight` and `--dry-run` build the test-network client without order methods, so they
cannot order. The kill switch is read only by `--orders`.

| Exit code | Meaning |
|---|---|
| 0 | `--preflight` passed; or the kill switch closed the position (`--orders`); `--dry-run` and `--orders` otherwise run until stopped |
| 1 | A start check refused or failed; or the kill switch could not read the position or did not end flat |
| 2 | Bad arguments or setup: a wrong flag, a bad `CARRY_SHADOW_LOG` or log directory, a missing or relative `CARRY_SHADOW_KILL_FILE`; or any uncaught error while running (printed as `carry-shadow: <message>` on stderr) |

Under a unit, use `Restart=on-failure` with `RestartSec=60`, and a start limit such as `StartLimitIntervalSec=3600`
with `StartLimitBurst=5`. Exits 1 and 2 restart the process: a test network that stays down, or a kill switch that
cannot close, restarts up to the limit and then the unit stays failed. It shows in `systemctl --user --failed` and its
journal says why. Fix the cause, then `systemctl --user reset-failed <unit>` and start it again.

## Settings

| Variable | Value | Needed by | Refused with |
|---|---|---|---|
| `CARRY_SHADOW_ORDER_HOST` | exactly `test.deribit.com` | all modes | `start check order host: REFUSED: ...` |
| `CARRY_SHADOW_MARKET_HOST` | exactly `www.deribit.com` (public data; never gets the key) | all modes | `start check market host: REFUSED: ...` |
| `CARRY_SHADOW_CLIENT_ID` | the sub-account's API client id (scopes `account:read`, `trade:read_write`, `wallet:read`) | all modes | `start check key: REFUSED: ...` |
| `CARRY_SHADOW_CLIENT_SECRET` | its secret, from an `EnvironmentFile=` of mode 0600, never on a command line | all modes | `start check key: REFUSED: ...` |
| `CARRY_SHADOW_ACCOUNT` | the sub-account's user name; the key must belong to it | all modes | `start check account: REFUSED: ...` |
| `CARRY_SHADOW_LOG` | absolute path of the order log; its directory must exist and be writable by its owner only (`install -d -m 0700`) | `--dry-run`, `--orders` | exit 2, `carry-shadow: CARRY_SHADOW_LOG must be ...` or `... directory must be ...` |
| `CARRY_SHADOW_KILL_FILE` | absolute path of the kill-switch file; it should not exist at start | `--orders` | exit 2, `carry-shadow: CARRY_SHADOW_KILL_FILE must be an absolute path` |

The test-network client refuses to start while any of these is set, even to an empty value: `HTTPS_PROXY`,
`HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, `https_proxy`, `http_proxy`, `all_proxy`, `no_proxy`, `NODE_OPTIONS`,
`NODE_USE_ENV_PROXY`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`. The
start then prints `carry-shadow: a start check failed: the test-network client refuses to run while <name> is set`.

Start checks, in order: order host, market host, key, clock (main market within 5 s of the host), test-network clock
(within 5 s), account. Every decision try checks both clocks again.

## What a day looks like

At 08:00 UTC the shadow decides (tries from 08:00:05 to 08:01:50). A healthy day leaves, by about 08:02 UTC:

- in the order log: one `decision` line and one `status` line; on a trade day also `order_sent`, `order_accepted`,
  `fill` and a `position` line;
- on stdout (the journal under a unit): one `STATUS carry-shadow <date> mode=<mode> outcome=<outcome> ...` line.

| `outcome` | Meaning |
|---|---|
| `trade`, `hold`, `skip` | `--dry-run`: the rule's action. In `--orders`, `hold` and `skip` mean no order was due |
| `filled` | The order (and its completion, if any) left the position within 10 USD of the target |
| `off target` | The orders went, but the position is more than 10 USD from the target |
| `refused` | The exchange refused the order; nothing was retried |
| `unconfirmed` | The position could not be read after the order: orders halt |
| `halted` | Orders are halted (see below); the shadow still decides and logs |
| `missed` | No try succeeded (clock, data or exchange error); `detail` says why. It prints no ALERT line |

**Watch for:**
- lines starting `ALERT carry-shadow |` (the script) or `[OrderLog] ALERT |` (the log);
- any `outcome=` other than `filled`, `hold` or `skip` (`halted` and `missed` print no ALERT line);
- a day with no STATUS line by 08:05 UTC. Its causes: the process is not running (check the unit is `active` and
  its newest journal line); it restarted on a day already decided (a `... already has a decision line ...` line);
  the kill switch stopped it (exit 0); or it started after 08:01:50, so its first decision is the next day.

An `[OrderLog] ALERT | Could not write an order event (<kind>) ...` line means that event is not in the log. When
the kind is `order_sent`, `order_accepted`, `fill` or `position`, the next reconcile compares against an incomplete
log: check the exchange position against the last `position` line, and reset with the kill switch if they differ.

The operator (the person who holds the test sub-account's key) owns these alerts and reads the unit journal every day, and records the result in the operator's own log (see the unit README, "Who reads it, and when").

## Orders, in short

- One market order a day for the difference between the position and the target, in whole 10 USD contracts,
  labelled `carry-shadow|rebalance`. A buy is always reduce-only, so the shadow never goes long.
- A partly filled order gets one completion order (`carry-shadow|complete`) for whatever is left, even one contract.
  Never a third. An order that fills nothing gets no completion: it ends `off target`.
- A refusal is logged as `order_refused` and not retried. A timeout is logged the same way, because the exchange may
  or may not have taken the order; the position read afterwards shows which.
- One decision per day: a day that already has a `decision` line in the log gets no second decision and no order,
  whatever mode wrote it. Keep separate logs for `--dry-run` and `--orders`.

## ALERT lines and what to do

| ALERT text (after `ALERT carry-shadow \| `) | Cause | Orders halted? Last `position` line | Action |
|---|---|---|---|
| `the exchange position <p> USD differs from the order log's <l> USD by more than 10 USD: no order until a person checks it ...` | At start or before the day's order, the exchange position is not the log's last `position` line (0 for a new log) | Halted for the life of the process (STATUS `halted`). Last `position` line unchanged | Find out why (a crash mid-order, a manual trade). Then reset with the kill switch (below) |
| `the position could not be read: <reason>` | `private/get_position` failed | At start: not halted, the daily check still runs. After an order: halted, STATUS `unconfirmed` with detail `the position after the order could not be read`, and **no** `position` line is written. In the kill switch: exit 1 | Check the exchange and the key, then restart. After `unconfirmed`, reset with the kill switch |
| `carry-shadow\|rebalance: sell <n> USD was refused (<reason>); no retry` (or `buy`, `complete`, `close`) | The exchange or the client refused, or the request failed | Not halted; tomorrow trades again. A `position` line is written, and an off-target ALERT usually follows (STATUS `refused`) | Read the reason (exchange error code). Fix funds or limits on the test site |
| `<label>: the fills could not be read (<reason>); the order's filled amount is used` | `private/get_user_trades_by_order` failed | Not halted. The `position` line is written as usual | None; the position read decides |
| `the position <p> USD is not within 10 USD of the target <t> USD` | After the order (and its completion, if any) the position is more than 10 USD from the target: a short fill, a zero fill or a refusal | Not halted. A `position` line with reason `off target` records the real position | None; tomorrow's order covers the gap |
| `the kill switch did not close the position (now <p> USD)` | The close was refused or partly filled | Exits 1. A `position` line with reason `kill switch` records the real position | Close on the test site, then run the kill switch again so a flat `position` line is written |
| `API shape: <method> has no "<field>"` | The exchange's reply lacks a field the shadow reads | That try fails; a start check exits 1. No `position` line | The API changed or a field name is wrong: fix the code, do not work around it |

A position within 10 USD of the target counts as reached (`filled`, reason `confirmed`). After a partial fill the
completion is sent for any residual, even one contract; only when the completion itself fills short can a residual
of 10 USD or less be recorded as `confirmed`.

`halt` never clears inside a running process. A test-site flatten by hand followed by a restart does **not** clear it
either: the log still holds the old position. Reset with the kill switch, which records the flat position.

## Kill switch and halt reset

1. Create the file named by `CARRY_SHADOW_KILL_FILE` (`touch`). A running `--orders` process sees it within 60 s;
   a starting one sees it after the start checks pass.
2. The shadow reads the position, sends one reduce-only market order to flat (none when already flat), reads the
   position again, writes a `position` line with reason `kill switch`, and exits 0. Not flat afterwards: exit 1.
3. Delete the kill file **before** the next start. While it exists, every start flattens and exits 0. A unit must use
   `Restart=on-failure`, never `Restart=always`, or it would loop.
4. Start `--orders` again. The exchange (flat) now matches the log's last `position` line (0), so the shadow trades.

The kill switch needs the start checks to pass, the main-market clock included. If the main market is down, flatten
on the test site by hand, and run the kill switch once it is back so the flat position is recorded.

## Restarts and crashes

- **Killed after `order_sent`, before the `position` line.** If more than 10 USD filled, the exchange no longer
  matches the log, so the next start prints the drift ALERT and halts: reset with the kill switch. If 10 USD or less
  filled, the difference is within the tolerance, so there is no ALERT and no halt, and the log is 10 USD stale until
  the next `position` line. If nothing filled, the next start matches and goes on. Step: after any crash or kill,
  compare the exchange position with the last `position` line by hand, and reset with the kill switch if they
  differ.
- **Killed after the `decision` line, before the order.** A restart on the same day sees the decision line and
  places no order that day, and that day has no `status` line. The position stays off target until the next day's
  decision. Step: none; expect no `status` line for that day, and the next day trades.
- **Killed mid-line.** The next start ends the partial line; reading prints one `[OrderLog] ALERT | Line <n> of the
  order log is not JSON ...` line and skips it.

## The order log

The carry log is the shadow's memory: its `decision` lines stop a second order on the same day, and its last
`position` line is what a restart reconciles against. **Never move, rotate or empty it** while the account holds a
position: a new log means position 0, so a short account halts, and a day already decided would be decided again. To
archive it, copy it. To start a fresh log on purpose: flatten with the kill switch, stop the shadow, move the log
away, then start.

## Stopping and rolling back

- **Stop:** stop the process (or the unit). The position stays open on the test network. To leave the account flat,
  use the kill switch first.
- **Roll back to deciding only:** flatten with the kill switch, then run `--dry-run` against a new log.
- **Remove it:** stop the process and revert the PR that added the order mode (#406). Nothing else in the repository
  reads `CARRY_SHADOW_*` or the carry log, and the live gate (`src/engine/livegate.js`) is unchanged.
