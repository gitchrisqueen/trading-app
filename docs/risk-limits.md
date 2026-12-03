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

Equity, for every limit here, is the account total in the order instrument's settlement currency (BTC for
`BTC-PERPETUAL`), realised plus unrealised P&L, as the connector reports it (`TradingLogic.getRiskEquity`). This is
not the sizing balance, which leaves the open position's unrealised P&L out (`docs/architecture.md`, Sizing). The
limits read it before every event, on every poll of the open orders and before every entry. An equity that is
unknown (not logged in, zero, not a number) refuses every entry until a known one arrives.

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
| Retry backoff | `closeRetryBaseMs`, `closeRetryMaxMs` | 1 s, 60 s | | the first retry is on the next poll, then 1 s, doubling, at most 60 s apart |
| Flatten on halt | `flattenOnHalt` | false | | see "Halt" below |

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
limit, the kill switch, and a risk state file that cannot be read or written.

**Protective orders are never blocked.** Stops, targets and market closes go out whatever the limits say. The only
order the limits stop is one that can open a position (an entry, not `reduce_only`).

## One choke point

`TradeManager.placeBracketOrder` asks `entryRiskRefusal()` before it reserves the instrument, for every entry: a
queued limit or stop-market entry, a confirmation (market) entry, a direct call. `getOrderPromise`, the engine's only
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

## The risk state file

A halt, the high-water mark, the trading day and its start equity, the daily pause and the loss streak are saved to
a small JSON file, so a restart cannot reset a limit. Its path comes from the `RISK_STATE_FILE` environment variable
(`config.js`). It must be an absolute path outside the repository, so it is never committed and a fresh checkout
cannot reset it. A live start-up without it refuses to start. Writes go to `<file>.tmp` and are renamed into place,
mode 0600. A file that exists but cannot be read or parsed halts the engine and is left untouched for the operator
to inspect. A write that fails halts the engine in memory and says so on every failure: that halt is not on disk, so
fix the file before restarting. Backtests and tests keep the state in memory.

## The kill switch

Checked before every event and before every entry. Set means halt.

- **File (works while running).** Set `TRADING_KILL_SWITCH_FILE` to an absolute path when starting the bot. To
  trip it, create that file (any content). The next event halts the engine.
- **Environment variable (works at start-up).** `TRADING_KILL_SWITCH` set to anything other than empty, `0`,
  `false` or `no` halts the engine at its first event. A running process cannot see a change to its environment,
  so use the file to stop a running bot.

An error reading either counts as set. To clear it: remove the file or unset the variable, then clear the halt it
caused (below). Clearing the halt while the switch is still set halts again at the next event.

## Clearing a halt

Stop the bot first, then:

```bash
node scripts/risk/clear-halt.js --state /abs/path/risk-state.json
```

prints the state and, when halted, the exact command to clear it. Clearing takes three deliberate arguments: `--clear`,
`--by "<your name>"` and `--confirm "<the halted limit>"`, which must name the limit exactly as printed (for example
`drawdown`). The halt record is kept as `lastHalt`, with who cleared it and when. The high-water mark stays, so a
drawdown halt trips again at the next equity reading unless equity has recovered or you add `--reset-high-water`,
which starts the mark again from the next reading. Any other mistake (a missing argument, a wrong `--confirm`, a
path inside the repository, a state that is not halted) is refused with exit code 1 and changes nothing.

## The live-trading gate

`src/engine/livegate.js`. Orders may go to Deribit's test network (`test.deribit.com`) with no setting. Any other host
needs two settings, both exact, both checked at start-up and again by the Deribit connector before every order:

1. `ALLOW_LIVE_TRADING` holding the exact value `yes-i-understand`.
2. `LIVE_TRADING_HOST` holding the exact host the bot connects to (the host of `DERIBIT_API_URL`).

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
  daily pause. A clock set forward by a day or more starts a new day early and can end a pause early. Retry backoff
  is never blocked by a clock set back.
- **Positions or orders made outside the bot.** The open-position and open-risk counts see one instrument; anything
  on another instrument or account is invisible to them.
- **The research defaults themselves.** None has been tested on data.
