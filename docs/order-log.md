# Order-event log

Issue #313. A Deribit run can write every order event to an append-only file, so an unattended test-network run
leaves evidence of its order path: what was sent, what the exchange accepted or refused, and every later change the
exchange reported (fills, cancels, refusals). Code: `src/orderlog.js`; tests: `__tests__/orderlog.unit.test.js`.

## Settings

| Variable | Meaning |
|---|---|
| `ORDER_LOG_FILE` | Absolute path outside the repository, for example `/var/lib/trading-app/orders-hourly.jsonl`. One file per account. Unset: the log is inert and nothing is written (backtests and tests are unaffected). |
| `ORDER_LOG_ACCOUNT` | A short label for the account, such as `hourly`, `daily` or `carry`: lower-case letters, digits, `-` or `_`, at most 32 characters. Required when `ORDER_LOG_FILE` is set. |

When the Deribit connector is built, the start stops with an error, before any order, on any of these: a relative
path; a path inside the repository, also through a linked directory; a missing or malformed account label; a directory
that does not exist; a file that cannot be opened for append (`ORDER_LOG_FILE is not writable: <reason>`). That check
opens the file once, so it exists (empty, mode 0600) from the start. A write that fails later, for example on a full
disk, is reported as below. The live gate (`src/engine/livegate.js`) is unchanged; the log never decides whether an
order goes.

## Writing

- One JSON object per line, appended. The file is created with mode 0600 and opened with `O_NOFOLLOW`.
- Each line is written and fsynced before the call that records it returns; the first line also fsyncs the directory.
  A short write is continued until the whole line, newline included, is written, so two lines never join.
- A failed write prints one line, `[OrderLog] ALERT | Could not write an order event (<kind>): <reason>. ...`, on
  stderr and returns. Trading goes on; that event is not on disk. When the line is written but the first directory
  fsync fails, the line is instead `[OrderLog] ALERT | Order event (<kind>): the line is written and the directory
  sync failed: <reason>. Trading continues.`

## Lines

Every line has `atMs` (wall clock), `account` and `kind`. `source` is `call` for the synchronous path and `channel`
for the asynchronous one.

| `kind` | Written when |
|---|---|
| `order_sent` | `placeOrder` (after its checks pass), `editStopOrder`, `cancelByLabel` or `closeOpenPosition` is about to call the exchange. `action` is `place`, `edit`, `cancel_by_label` or `close_position`. |
| `order_accepted` | That call came back without an error. |
| `order_refused` | That call failed, or `placeOrder` refused before sending (the live gate, the argument checks); or a `user.orders` message reports the order `rejected`. |
| `fill` | A `user.orders` message shows a larger `filled_amount` than the last one for that order. |
| `cancel` | A `user.orders` message reports the order `cancelled` (with the exchange's `cancel_reason` as `reason`). |
| `order_update` | Any other `user.orders` message that differs from the order's last one (for example `open`, `untriggered`). |
| `decision` | The carry shadow's daily decision (issue #406, `scripts/testnet/carry-shadow.js`). |
| `status` | The carry shadow's daily STATUS line. |
| `position` | The position the carry shadow read after an order or the kill switch; its restart reconcile compares against the last one. |

Order states are those of the Deribit API: `open`, `filled`, `rejected`, `cancelled`, `untriggered`. A message
identical to the order's last one is dropped, so a repeated message is recorded once; the last 2000 orders are
remembered for this.

## What a line may hold

Each `kind` has a field allowlist (`FIELDS` in `src/orderlog.js`): `source`, `action`, `instrument`, `label`,
`order_id`, `side`, `type`, `amount`, `price`, and for every kind except `order_sent`, `state`, `filled_amount`,
`average_price`, `reason`. The carry shadow's kinds carry `source`, `mode` and `point_ms`, plus the decision record's
fields (`decision`), the outcome, position, target, equity and detail (`status`), or the instrument, position, target
and reason (`position`). Any other key is dropped, so no account id, user id or request reaches the file. Text is
cut to one line of at most 200 characters; e-mail addresses, any run of 32 or more token characters, and the
connection's own key and secret are replaced by `[redacted]`. A `reason` keeps only an exchange error's `code`,
`message`, `data.reason` and `data.param`.

Matching a line to a backtest-style rejection is by label and time, as `docs/backtest-metrics.md` describes; the
in-memory `getRejections()` list is unchanged.

## Operating it

- **Directory.** The operator creates it before the start, owned by the user the bot runs as, mode 0700, for example
  `install -d -m 0700 /var/lib/trading-app`. The bot never creates a directory. Put it on local disk: every event is
  written and fsynced synchronously, before the order call returns or the engine sees the order update, so a slow or
  network mount slows order handling.
- **Health.** A start that passed the check above has an empty file. The first line appears with the first order
  call, not at start. Watch stderr for `[OrderLog] ALERT`: each such line is an event that is not on disk, so the log
  is incomplete from that point. A run with no ALERT line and no order calls has an empty file.
- **Size and rotation.** The file only grows; there is no built-in rotation or size cap. Rotate it only while the bot
  is stopped (move the file away; the next start creates a new one). A full disk makes every write fail with an ALERT
  line; trading goes on. **Not the carry shadow's log** (`CARRY_SHADOW_LOG`): the shadow reconciles against it and uses
  it to decide once a day, so never move it while the account holds a position; copy it to archive it
  ([carry-shadow.md](carry-shadow.md), "The order log").
- **Reading.** Parse line by line. A process killed in the middle of a write can leave a last line that is not
  complete JSON; skip it. `readOrderLog(file)` in `src/orderlog.js` does this and prints one ALERT for each line it
  skips; `endPartialLine()` ends such a line at start, so the next line starts on its own.
- **Turning it off (rollback).** Unset `ORDER_LOG_FILE` and restart. Nothing else changes: no other code path reads
  the file, and there is nothing to migrate. Reverting the change removes the variable's effect the same way. This
  does not apply to the carry shadow, which does not read `ORDER_LOG_FILE` and needs its log at `CARRY_SHADOW_LOG`;
  its stop and rollback steps are in [carry-shadow.md](carry-shadow.md).
