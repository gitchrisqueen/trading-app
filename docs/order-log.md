# Order-event log

Issue #313. A Deribit run can write every order event to an append-only file, so an unattended test-network run
leaves evidence of its order path: what was sent, what the exchange accepted or refused, and every later change the
exchange reported (fills, cancels, refusals). Code: `src/orderlog.js`; tests: `__tests__/orderlog.unit.test.js`.

## Settings

| Variable | Meaning |
|---|---|
| `ORDER_LOG_FILE` | Absolute path outside the repository, for example `/var/lib/trading-app/orders-hourly.jsonl`. One file per account. Unset: the log is inert and nothing is written (backtests and tests are unaffected). |
| `ORDER_LOG_ACCOUNT` | A short label for the account, such as `hourly`, `daily` or `carry`: lower-case letters, digits, `-` or `_`, at most 32 characters. Required when `ORDER_LOG_FILE` is set. |

A relative path, a path inside the repository or a missing or malformed account label stops the start with an error,
before any order. The live gate (`src/engine/livegate.js`) is unchanged; the log never decides whether an order goes.

## Writing

- One JSON object per line, appended. The file is created with mode 0600 and opened with `O_NOFOLLOW`.
- Each line is written and fsynced before the call that records it returns; the first line also fsyncs the directory.
- A failed write prints one line, `[OrderLog] ALERT | Could not write an order event (<kind>): <reason>. ...`, on
  stderr and returns. Trading goes on; that event is not on disk.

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

Order states are those of the Deribit API: `open`, `filled`, `rejected`, `cancelled`, `untriggered`. A message
identical to the order's last one is dropped, so a repeated message is recorded once; the last 2000 orders are
remembered for this.

## What a line may hold

Each `kind` has a field allowlist (`FIELDS` in `src/orderlog.js`): `source`, `action`, `instrument`, `label`,
`order_id`, `side`, `type`, `amount`, `price`, and for every kind except `order_sent`, `state`, `filled_amount`,
`average_price`, `reason`. Any other key is dropped, so no account id, user id or request reaches the file. Text is
cut to one line of at most 200 characters; e-mail addresses, any run of 32 or more token characters, and the
connection's own key and secret are replaced by `[redacted]`. A `reason` keeps only an exchange error's `code`,
`message`, `data.reason` and `data.param`.

Matching a line to a backtest-style rejection is by label and time, as `docs/backtest-metrics.md` describes; the
in-memory `getRejections()` list is unchanged.
