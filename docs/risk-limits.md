# Risk limits, the kill switch and the live-trading gate

Task T24 (issue #69) of the [strategy alignment plan](plans/strategy-alignment-plan.md). This page fills the
"Risk Management" heading of the strategy document, which was empty. The bot is not deployed. Turning on live
(real-money) trading is the owner's decision; this task makes it harder, not easier, to do by accident.

Code: `src/engine/risklimits.js` (the limits, pure apart from the state file), `src/engine/livegate.js` (the gate),
the TradeManager's choke point (`entryRiskRefusal`, `enforceRiskLimits` in `src/engine/trademanager.js`),
`scripts/risk/clear-halt.js` (the operator step). Tests: `__tests__/engine.risklimits.unit.test.js`.

Every default below is a **research default, untested**. None has been tuned on data. The plan's go/no-go list
(spec section 14) asks for a drawdown of at most 20% in backtests; the 15% stop sits inside that, nothing more.

## The limits

Equity, for every limit here, is the account equity in the order instrument's settlement currency (BTC for
`BTC-PERPETUAL`), realised plus unrealised P&L (`TradingLogic.getRiskEquity`). On Deribit it is the `equity` field of
the account summary and the `user.portfolio.<currency>` channel alone (BTC, or a coin named in the connector's
`accountCurrencies` option, each with its own receive time), which Deribit defines as the cash balance plus futures
session UPL and RPL plus the options mark value (`private/get_account_summary` in Deribit's API reference), so it
already holds the open P&L. On Deribit the connector's `getAccountTotalBTC` returns the same `equity` figure, without
adding `total_pl` on top, and the sizing reads that one. The risk limits differ from the sizing balance in that the
sizing leaves the open position's unrealised P&L out (`docs/architecture.md`, Sizing). On the backtest connectors it
is the simulated account total.

The limits read it before every event, on every poll of the open orders and before every entry. An equity that is
unknown (not logged in, zero, not a number, or in a coin the connector does not track) refuses every entry until a
known one arrives. So does a stale one: the exchange equity carries the time it was received, and one older than
`maxEquityAgeMs` (default 60 s) counts as unknown. Another currency's figure is never used in its place. Before weighing queued entries and on every poll the engine asks the exchange for the account summary of
each tracked currency once that currency's equity is older than half that age, because the portfolio channel may
only push on a change.

| Limit | Parameter | Default | Response | Why this default |
|---|---|---|---|---|
| Daily loss | `maxDailyLossPct` | 0.03 | pause until the next trading day | three full 1% losses (the default `riskPct`) in one day, or about one and a half at the 2% cap |
| Trading day start | `dayStartHourUtc` | 8 | | Deribit's daily candle opens at 08:00 UTC, so the day matches the HTF bar of the `daily` preset |
| Drawdown stop | `maxDrawdownPct` | 0.15 | halt | below the 20% maximum drawdown the plan's go/no-go list allows (spec section 14) |
| Open positions | `maxOpenPositions` | 1 | that entry is refused | the engine holds one bracket per instrument and trades one instrument (T25); this makes that a stated limit |
| Total open risk | `maxOpenRiskPct` | 0.02 | that entry is refused | the spec's 2% per-trade cap, applied to everything open at once |
| Loss streak | `lossStreakLimit`, `lossStreakPauseMs` | 5, 24 h | pause for 24 h | five losses in a row at 1% is about 5% down; a day's pause is time to look before the next |
| Handler errors | `maxHandlerErrors`, `handlerErrorWindowMs` | 5 in 10 min | halt | one failing event is logged and the next one runs (T10); five in ten minutes means the engine cannot decide |
| Stuck handler | `maxHandlerStuckMs` | 3 min | halt | the stall alarm (`maxEventDurationMs`, 60 s) prints from the first minute; three minutes of a blocked queue means order updates are not being handled |
| Failed closes or cancels | `maxFailedCloses` | 5 in a row | halt | five failures in a row is an exchange or connection problem, not a single rejected request |
| Failed stop edits | `STOP_EDIT_ESCALATE_AT` (a constant in `src/engine/trademanager.js`, not a parameter) | 10 in a row, per bracket | halt (`failed-stop-edits`) | see "Failed stop edits" below |
| Retry backoff | `closeRetryBaseMs`, `closeRetryMaxMs` | 1 s, 60 s | | the first retry is on the next poll, then 1 s, doubling, at most 60 s apart |
| Flatten on halt | `flattenOnHalt` | false | | see "Halt" below |
| Equity age | `maxEquityAgeMs` | 60 s | that entry is refused | a balance a minute old may already be past a limit in a fast market; the account summary is re-read after 30 s |
| Clock skew | | more than 1 day | halt | a saved trading day more than a day ahead of the clock means the clock jumped or is wrong, so the daily baseline cannot be trusted |
| Clock jump while running | `maxClockJumpMs` (a `RiskLimits` option, not a parameter) | 1 h either way | halt (`clock-skew`) | while the process runs, the wall clock and a monotonic clock must move together; see "Clock jumps while running" below |

How each is measured:

- **Daily loss.** `(start-of-day equity - equity) / start-of-day equity`, where the start-of-day equity is the first
  reading at or after 08:00 UTC. Realised and unrealised losses both count, since both are in equity. At or above
  the limit, entries pause until the next 08:00 UTC. The pause holds even if equity recovers the same day.
- **Drawdown.** `(high-water mark - equity) / high-water mark`. The mark is the highest equity seen; it only rises.
- **Open positions.** 1 while a bracket is active or the position is not flat (an unknown position counts as open).
- **Total open risk.** The sum, over the brackets placed and not yet released, of each one's loss at its stop as a
  share of equity (the sizing figure, `lossAtStop`, fees and slippage included), plus the new entry's. A bracket
  adopted after a restart has no recorded figure and counts as `riskPct` (or 2% when that is not set).
- **Loss streak.** A trade's result is the equity change from the moment its legs were armed to its release, fees
  included. Below zero adds one; anything else resets the count to zero.
- **Handler errors.** Event handlers that threw, counted over a sliding window of `handlerErrorWindowMs`.
- **Stuck handler.** One handler still running after `maxHandlerStuckMs` of real time (a timer, not the engine
  clock).
- **Failed closes and cancels.** Market closes and order cancels are counted apart, so a cancel that works does not
  hide a close that keeps failing. A success resets its own count.

Every parameter is checked at construction, at `init` and before every entry. A value out of its allowed range
(`RISK_PARAM_RULES` in `src/engine/risklimits.js`; for example `maxDailyLossPct` above 0 and at most 0.2) refuses the
start, or, when set after start-up, refuses every entry: a bad value never loosens a limit.

## The two responses

**Pause entries.** No new bracket is queued or placed. On the next poll the queue is emptied and every resting entry
is cancelled (an entry that partly filled keeps the legs of its filled part). Open positions keep their stop and
target and are managed as normal: stop moves, the missed-entry rule, reconcile. A pause ends by itself: the daily
pause at the next 08:00 UTC, the streak pause after `lossStreakPauseMs`. The open-positions and open-risk limits
refuse only the entry in front of them; they cancel nothing.

**Halt.** Everything a pause does, and it does not end by itself. It is written to the risk state file, survives a
restart, and refuses every entry until an operator clears it. Open positions keep their stop and target and stay
managed, so a halt never leaves a position unprotected. With `flattenOnHalt: true` the open position is also
cancelled and closed at market once per halt; it is off by default because closing into a fast market can be the
worse choice: the stop is already resting, and a market close in a gap or a thin book can fill further away than the
stop would have. A halt trips on: the drawdown stop, the handler-error limit, a stuck handler, the failed-close
limit, failed stop edits, the kill switch, a risk state file that cannot be read or written, and a clock skew
(`clock-skew`, see the limits table).

**Protective orders are never blocked.** Stops, targets and market closes go out whatever the limits say. The only
order the limits stop is one that can open a position (an entry, not `reduce_only`).

## One choke point

`TradeManager.placeBracketOrder` asks `entryRiskRefusal()` before it reserves the instrument, for every entry: a
queued limit entry, a queued stop-market entry (sent only under `exitRules: 'legacy'` since #179), a confirmation (market)
entry, a direct call. A limit entry missed because price is already in its zone (#179) sends nothing, so the limits
are not asked. `getOrderPromise`, the engine's only
call to `broker.placeOrder`, refuses any order that is not `reduce_only` while a pause or halt is in force or equity
is unknown, so a path that skipped the first check still sends nothing. `queueOrder` refuses to queue during a pause
or halt. A test reads the TradeManager source and fails if a second `placeOrder` call, or a second opening order,
appears.

## Alerts

Every trip prints one line to stderr, whatever the debug setting:

```
[TradingLogic.js] RISK LIMIT | daily-loss | measured: 3.24% | threshold: 3.00% | action: pause entries until ...
```

with the limit, the measured value, the threshold and the action taken. The same facts go to the optional `onAlert`
callback (`new TradingLogic(connector, debug, {onAlert: (alert) => ...})`), so a notifier can be attached later. No
notifier is built; a callback that throws is ignored. A refused entry prints one `Entry refused by the risk limits`
warning per distinct reason, not one per bar.

## Failed stop edits

Issue #252. Code: `TradeManager.moveStop` and `fitStopToPosition` in `src/engine/trademanager.js`. Tests:
`__tests__/engine.stopedit-escalation.unit.test.js` and the partial-target cases in
`__tests__/engine.exits.v08b.unit.test.js`. Like the limits above, the numbers here are research defaults, untested.

**Trail and breakeven edits.** A stop move that the exchange refuses (or that throws) leaves the old stop resting. The
stop only moves toward profit, so the old stop is the same protection the trade had before the move. Every poll
computes the stop again and sends the edit again: there is no cap and no backoff on the retry. What is throttled is
the alert line:

```
[TradingLogic.js] BRACKET ALERT | BTC-PERPETUAL | UID <uid> | Stop edit 9900 -> 10000 failed: refused, exchange error 10028 too_many_requests (3 in a row). The old stop stays; the next poll retries.
```

- It prints on failures 1 and 3, then on every 10th (10, 20, 30, ...). The first line says at once that an edit
  failed; the third says it is not a one-off; after that one line per ten failures keeps the log readable when the
  poll runs on every bar update.
- A success after failures prints one line, `accepted after N failures in a row`, and resets the count, so the
  silence between throttled lines is never mistaken for a recovery.
- **Escalation at 10 failures in a row** for one bracket: one line tagged `BRACKET ESCALATION`, and the risk limits
  halt with `failed-stop-edits` (one `RISK LIMIT` line). The halt is the existing halt above: new entries are refused
  and resting entries cancelled until an operator clears it, protective orders still go out, and stop edits keep
  being retried on every poll. If a halt is no longer in force while the failures go on, the next failure halts
  again. The count is per bracket and in memory: it is dropped when the bracket finishes, and a restart starts it at
  zero.
- Why a halt and not a market close: the position is still protected by its old stop, and the edits failing means
  the exchange is not taking the engine's order changes. New trades, whose own protective legs need that same path,
  are the risk, so they are what stops. The halt is the most conservative response the engine already has; it needs
  a human to clear it and survives a restart. Closing the position stays the operator's choice through
  `flattenOnHalt` (off by default; when it is on, this halt closes the position at market like any other). Nothing
  is paged or sent anywhere: the lines go to stderr and to `onAlert` as above.
- Why 10: a failed trail edit leaves a protected position, where a failed close (`maxFailedCloses`, 5) leaves one
  the engine wanted gone, so the bar is higher. Ten failures across ten polls is more than one burst of refusals,
  such as a short rate limit, should cause.
- **No refusal is classed as transient or permanent.** Every failure counts the same. The alert shows the exchange's
  error code and message so a person can tell a rate limit from a rejection (for example a stop already triggered,
  or a price off the tick). A rule that took a permanent refusal for a transient one would only retry, which the
  engine does anyway; one that took a transient refusal for a permanent one could stop retrying a needed move.

**The exchange error on the alert line.** `editStopOrder` keeps its `Promise<boolean>` contract. When the Deribit
connector's edit fails it also keeps the error in `lastStopEditError`, `{orderId, code, message}` (code `null` for
a failure without one, such as a lost connection), and clears it after an accepted edit. The engine reads it right
after the call and uses it only when its `orderId` is the order just edited, so an older error is never shown for a
later edit. The message is put on one line and cut to 200 characters. A connector that keeps no error (the backtest's
simulated broker) shows `refused`.

**The stop cut after a partial target (V08b).** When the partial target fills, `fitStopToPosition` cuts the stop to
the open position, and moves it to breakeven when the setting says so. If that edit is refused or throws, the old
stop stays resting, at its old price and for the old, larger size. It is `reduce_only`, so it can only close the
position, never open one the other way. The cut is tried once more, on the first poll at least 1 s (`STOP_FIT_RETRY_MS`)
after the refusal; until then no other stop move is sent for that bracket. Refused again, the rest is closed at
market, as before #252. Accepted, the trade goes on with the cut stop.

- For one retry: before #151 the live connector never reported a refused edit, so this close ran only in
  backtests. Live, a refusal can be a short rate limit, and closing at market on it pays the taker fee and the spread
  and gives up the rest of a trade that has already taken its partial profit.
- Against waiting longer: until the retry the rest's stop is at its old price, not at breakeven, and larger than the
  position. One retry, at least 1 s later, bounds that to about one poll; the silent-drop check (a stop still
  larger after an accepted edit to that size closes the rest) still applies after the retry.
- In a backtest the retry runs on the next bar, since the simulated clock moves a bar at a time.

## The risk state file

A halt, the high-water mark, the trading day and its start equity, the daily pause and the loss streak are saved to
a small JSON file, so a restart cannot reset a limit. Its path comes from the `RISK_STATE_FILE` environment variable
(`config.js`). It must be an absolute path outside the repository, so it is never committed and a fresh checkout
cannot reset it. **Every Deribit start needs it, the test network included**: without it, or when its directory is
missing or not writable, `src/app.js` refuses to start and exits with code 1 before connecting. The engine itself
also refuses to be built without a state file on any exchange connector that is not on the test network.

Writes go to `<file>.tmp` and are renamed into place, mode 0600; keep the directory owner-only (mode 0700). A file
that exists but cannot be read or parsed halts the engine and is left untouched for the operator to inspect. A write
that fails halts the engine in memory and says so on every failure: that halt is not on disk, so fix the file before
restarting. Before each write the engine re-reads the file, and a halt found there is adopted, never overwritten.
One engine per file: the engine takes `<file>.lock` (its process id and a token) and a second engine on the same file,
in this process or another, refuses to start while the first runs. `src/app.js` removes the lock on a normal exit,
SIGINT and SIGTERM. A lock left by a process that no longer runs is taken over, and so is one holding this process's
own id that this process does not hold (a container restarted with the same process id). A lock whose id now belongs
to an unrelated running process refuses the start; remove that lock file by hand only after checking no engine runs.
Backtests and tests keep the state in memory.

How the lock is taken (#167). The lock holds `<pid>:<pid>.<time>.<random>`: the process id and a token unique to
that start. It is written to a private temporary file, which is then hard-linked to `<file>.lock`. The code relies
on the link failing with EEXIST when the target exists, so exactly one process creates the lock and it is never seen
empty; it checks nothing else about the file system. A file system that refuses hard links (some network and FUSE
mounts return EPERM or ENOTSUP) refuses the start with the link error. NFS is not supported: a retransmitted link
can report EEXIST after it succeeded. A lock that is empty or not a number (left by a version before #167, which
wrote it in two steps) is read again three times, 10 ms apart, before it is judged. A stale lock is removed only by
the process that creates `<file>.lock.takeover` (the same way), and only while the lock still holds exactly what it
judged stale; it then creates a new lock like any other process. A lock created meanwhile by a new process with the
stale lock's process id (a container restarted as pid 1) carries a different token, so it is left alone. So two
processes that see the same stale lock cannot both take it, and a lock created meanwhile is never removed. A clean
stop removes the lock only while it still holds that engine's token. A `.takeover` file lives for microseconds. If a
process dies inside that window, or the file cannot be removed (this is logged), the file stays and every start that
finds a stale lock refuses and names it: check that no engine runs, then remove it by hand. A crash between writing
the temporary file and removing it can leave a `<file>.lock.<id>.<time>.<random>.tmp` file; it is never read and can
be deleted.

What the lock does not protect. Two process-id namespaces sharing one state file, for example two containers that
both run as pid 1 and mount the same volume: each reads the other's process id as its own, or as a process it cannot
see, so both can start. Run one container per state file. Mixed versions: an engine from before #167 writes the lock
in two steps, overwrites a lock it judges stale in place and removes the lock on stop without checking whose it is,
so it bypasses the takeover; and this version takes over an older engine's lock that stays empty for more than about
30 ms. Stop every older engine before starting this version on the same file.

**Keep it on persistent storage.** Deleting the file, pointing `RISK_STATE_FILE` somewhere new, or keeping it on a
container's writable layer (lost when the container is recreated) starts the engine with no halt, no high-water mark,
no daily baseline and no loss streak: start-up cannot tell a first run from a lost file. In a container, put the file
on a mounted host directory or a named volume. None is set up for it here: the Dockerfile declares no volume, and
the only mount in the compose files (`docker-compose.dev.yml`) is the app source, which is inside the repository.
Handler-error counts, failed-close counts and retry backoff are kept in memory only and start again on a restart.

## Running it

What `src/app.js` reads for a Deribit start (`LOGIC_TYPE=deribit`, `npm run startlocal` or `npm start`), on the test
network:

```bash
DERIBIT_API_URL=test.deribit.com
DERIBIT_API_KEY=...            # testnet key, kept out of the repository
DERIBIT_API_SECRET=...
RISK_STATE_FILE=/var/lib/trading-app/risk-state.json     # required; absolute; outside the repository
TRADING_KILL_SWITCH_FILE=/var/lib/trading-app/KILL       # optional; absolute; create the file to halt
```

At start-up it prints the gate's decision, the risk state file and whether the kill-switch file is armed (`Kill switch
file NOT SET ...` when it is not). Live (real-money) trading also needs `ALLOW_LIVE_TRADING` and `LIVE_TRADING_HOST`,
described under "The live-trading gate"; no example is given for them on purpose.

**Rolling back.** Reverting this change removes every limit, the kill switch and the gate: a build without it ignores
the state file and trades on the test network or any other host it is given. Leave the bot stopped while a revert is
in place.

## The kill switch

Checked before every event and before every entry. Set means halt.

- **File (works while running).** Set `TRADING_KILL_SWITCH_FILE` to an absolute path when starting the bot (a
  relative path refuses the start). To trip it, create that file (any content). The next event halts the engine.
  It works only if it was set when the bot started: the start-up line says `Kill switch file: <path>` when it is
  armed and `Kill switch file NOT SET` when it is not. Keep its directory readable by the bot: a directory the bot
  cannot read makes the file look absent.
- **Environment variable (works at start-up).** `TRADING_KILL_SWITCH` set to anything other than empty, `0`,
  `false` or `no` halts the engine at its first event. A running process cannot see a change to its environment,
  so use the file to stop a running bot.

An error reading either counts as set. To clear it: remove the file or unset the variable, then clear the halt it
caused (below). Clearing the halt while the switch is still set halts again at the next event.

## Clearing a halt

Stop the bot first (the script refuses to clear while a running engine holds the state file's
lock), then:

```bash
node scripts/risk/clear-halt.js --state /abs/path/risk-state.json
```

prints the state and, when halted, the exact command to clear it. Clearing takes three deliberate arguments: `--clear`,
`--by "<your name>"` and `--confirm "<the halted limit>"`, which must name the limit exactly as printed (for example
`drawdown`). The halt record is kept as `lastHalt`, with who cleared it and when. The high-water mark stays, so a
drawdown halt trips again at the next equity reading unless equity has recovered or you add `--reset-high-water`,
which starts the mark again from the next reading. Clearing a `clock-skew` halt also resets the trading day, its
start equity and the daily pause, so the next equity reading starts the day again; check the host clock first. Any other mistake (a missing argument, a wrong `--confirm`, a
path inside the repository, a state that is not halted) is refused with exit code 1 and changes nothing.

## Clock jumps while running

The trading day and both pauses are read from the wall clock, which the host can step (a bad time sync, a virtual
machine resumed from a snapshot, an operator setting the time). So at every equity reading and every risk check the
engine also reads a monotonic clock, `performance.now()` in ms, which a change to the wall clock does not move. It
compares how far each clock moved since the last check. If they differ by more than `maxClockJumpMs` either way, the
engine halts with `clock-skew` before it rolls the trading day or reads a pause. A clock reading that is not a finite
number also halts. The halt is the same one as above: it is saved, survives a restart, and is cleared with
`clear-halt.js --confirm clock-skew`, which also resets the trading day.

- **Both directions.** Forward, a jump could start the next trading day early, reset the day's start equity and end
  the daily or loss-streak pause. Back, a jump could make the engine read a pause against an earlier trading day.
- **A suspended host.** On Linux the monotonic clock does not advance while the machine sleeps, so a suspend of more
  than 1 h halts too. That is deliberate: the bot saw nothing during the sleep, and the operator should look before
  entries resume. A shorter suspend does not halt. This was reasoned for Linux hosts only. A process that is frozen
  rather than suspended (a paused container, a stopped process) keeps both clocks moving, so it does not halt.
- **Only between checks.** Each check compares with the one before and then moves its reference to now. Slow drift
  between the two clocks (time-sync slewing) therefore never adds up to a halt, and after a `clock-skew` halt the
  next check starts clean. The same holds for several separate steps that are each under the limit: they are not
  added up. There is no clear inside a running process: the operator stops the bot, runs
  `clear-halt.js`, and the new process starts with fresh readings of both clocks.
- **The halt in force is kept.** If another limit has already halted the engine, a clock jump neither replaces that
  halt nor alerts again.
- **Clearing it resets the day.** Clearing a `clock-skew` halt resets the trading day, its start equity and the daily
  pause, as described under "Clearing a halt". After a suspend, that also lifts a daily-loss pause that was in force
  before it: check the account and the day's loss before you clear.
- **Fails closed.** There is no setting that turns the check off. `maxClockJumpMs` must be a number of ms above 0
  and at most one day, and a `monotonicClock` must return a finite number; anything else stops the start with an
  error. A backtest passes its simulated clock as the monotonic clock as well, since its bars jump hours at a time.
- **Why 1 h.** It is wide enough that a normal time-sync correction, which is seconds, never halts, and that a short
  suspend does not either. It is narrow enough that a jump across the 08:00 UTC day boundary of more than an hour is
  caught. The cost is the gap above: a jump of up to 1 h can end a pause up to 1 h early.

## The live-trading gate

`src/engine/livegate.js`. Orders may go to Deribit's test network (`test.deribit.com`) with no gate setting (the
risk state file is still required, see above). Any other host needs two settings, both exact, both checked at start-up
and again by the Deribit connector before every order:

1. `ALLOW_LIVE_TRADING` holding the exact value `yes-i-understand`.
2. `LIVE_TRADING_HOST` holding the exact host the bot connects to (the host of `DERIBIT_API_URL`).

`DERIBIT_API_URL` is read strictly: a host name with an optional `https://` or `wss://` scheme, an optional port and
an optional trailing `/`. Anything else (credentials with `@`, a backslash, a path, a query, spaces) is no host and is
refused, so the gate can never read a different host from the one the connection uses. The connection is then made
to the host the gate decided on, not to the raw setting.

Absent, wrong, or naming a different host: `src/app.js` prints why and exits with code 1 before connecting, and the
connector refuses every order. The start-up line names the host only, never a key or secret. The connector decides
once, when it is built, so a protective order for a position opened under the gate is never refused by a later
change. Nothing in this repository sets either variable, in any file, script, compose file or example, and a test
fails if one does. Setting them is the owner's decision, made outside the repository. Note that the WebSocket client
connects to `www.deribit.com` (real funds) when it is given no host; the gate refuses that host unless both
settings name it.

## What the limits do not protect against

- **Gaps through stops.** A stop-market order fills at the next price, which can be far past the stop in a fast
  market or a gap. A trade can lose more than its planned risk, and the day's loss can end well past the daily
  limit: the limit stops new entries, it cannot undo a fill.
- **Exchange outages.** If the exchange or the connection is down, no order (protective or not) can be sent, cancelled
  or closed. The limits halt after repeated failures, but they cannot close a position the exchange will not accept
  orders for.
- **A wrong account balance.** Every limit trusts the equity the connector reports. A wrong or stale balance (a
  connector bug, a deposit or withdrawal, funds moved by hand) moves the daily start, the high-water mark and every
  percentage. A deposit raises the mark; a withdrawal looks like a loss and can trip the drawdown halt.
- **Clock changes.** The trading day only moves forward, so a clock set back cannot reset the day's loss or lift the
  daily pause. While the process runs, a jump of the wall clock of more than `maxClockJumpMs` (1 h) either way halts
  the engine before the jump can start a trading day or end a pause (see "Clock jumps while running" above). What is
  still not caught: a jump that happened while the process was stopped (the monotonic clock starts again with each
  process), and a jump of up to 1 h, which can end a daily or loss-streak pause up to 1 h early. A saved trading day
  more than a day ahead of the clock still halts (`clock-skew`) after a restart. Retry backoff is never blocked by a
  clock set back.
- **Positions or orders made outside the bot.** The open-position and open-risk counts see one instrument; anything
  on another instrument or account is invisible to them.
- **The research defaults themselves.** None has been tested on data.
