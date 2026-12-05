# Carry paper test: unit templates and the liveness watcher

Templates for the systemd user units that run the funding-carry paper test, and the watcher that checks the runner is
alive. The test itself is pre-registered in
[`docs/go-no-go/forward-test-carry-testnet.md`](../../../docs/go-no-go/forward-test-carry-testnet.md): section 6
(operations) and section 9, items 7 and 8, describe what is here. The runner places no order and holds no key, and so do
the units: there is no `EnvironmentFile=` in any of them, and none may be added.

- `carry-fwd-paper.service`: the runner. `Restart=on-failure`, 60 s between starts, at most 5 starts an hour.
  Sandboxed with `NoNewPrivileges`, `ProtectSystem=strict` and `PrivateTmp`, and it may write to the state folder only.
- `carry-fwd-watch.service`: the watcher, a one-shot run of `scripts/forward/carry-watch.js`. It may write to the
  status folder only.
- `carry-fwd-watch.timer`: runs the watcher at 08:15 UTC and then at minute 15 of every hour.
- `carry-fwd-watch.service.d/10-paths.conf.example`: the drop-in that sets the three variables of the watcher.

Every `<PLACEHOLDER>` is replaced in a private copy of the file. No host name, path or alert channel is written in this
repository.

## Install

Work in a dedicated clean checkout at the forward frozen commit, and install from the lockfile:

```bash
npm ci
```

Then copy the templates into your user unit folder, replace the placeholders, and run `systemctl --user daemon-reload`.
Create the state folder and the status folder first: `ReadWritePaths=` fails the start when a folder is missing. The
state folder is created empty and stays empty until the runner writes the first line of its ledger. The units run
`/usr/bin/env node`, so `node` must be on the user manager's `PATH`. If it is not, put the absolute path of `node` in
the private copy of `ExecStart=`.

## Run order

The order is fixed, so that the watcher is proved on a rehearsal unit before the real attempt and never alerts on the
real attempt's empty ledger. The pre-start checks of section 6 that need no unit (reproduction, public data, point 0,
host, frozen state, kill switch) come first and are not repeated here.

1. Install as above on the forward frozen commit, with the watcher's drop-in set to the real unit's names.
2. Make the rehearsal unit: a copy of `carry-fwd-paper.service` whose `ExecStart=` adds `--scratch-state <scratch>`.
3. Start the rehearsal unit with a throwaway valid `CARRY_FWD_POINT0` and `ReadWritePaths=<scratch>`, then reboot check.
4. Point the watcher's drop-in at the rehearsal unit and its scratch ledger, run the watcher, then stop the unit.
5. Run the watcher against the stopped rehearsal unit and read its status file and its one `ALERT` line.
6. Remove the rehearsal unit and its scratch folder, and delete the rehearsal's status file and dedup record.
7. Reset the drop-in to the real unit and the attempt's ledger, and disable the timer until the real unit starts.
8. Read `systemctl --user cat carry-fwd-watch.service`: it shows the restored values. Then the state-folder check.
9. Run the freeze: open the freeze PR, merge it, and set `CARRY_FWD_POINT0` in the real unit.
10. Start the real unit, check that it waits for point 0, and only then enable the timer.

Step 5 expects, for the stopped rehearsal unit, `unit_active: false`, `inactive_reason: "stopped-by-operator"` and
`failing_checks: ["unit-inactive"]`. The scratch ledger holds no `stopped` record, so the watcher does not stand down.

## What the watcher reads and writes

- **Reads:** `systemctl --user show <unit>` and the ledger, read only. It holds no key and makes no network call.
- **Configuration:** `CARRY_FWD_WATCH_UNIT`, `CARRY_FWD_WATCH_LEDGER` (the path of `ledger.jsonl`, or of its folder) and
  `CARRY_FWD_WATCH_STATUS` (an absolute path). It refuses to run without all three.
- **Writes:** the status file, rewritten on every run (a temporary file in the same folder, then a rename; mode 0600),
  and a small dedup record next to it, `<status file>.alerts.json`.
- **`ALERT` lines:** `ALERT | carry-fwd-watch | <what> | <next action>` on standard error, so in the unit's journal. One
  per distinct failure per UTC day. Nothing is posted anywhere else.
- **Exit code:** 0 after a run, whatever it found; 1 when a state file could not be written; 2 for a bad configuration.

## The status file

One JSON object, schema `carry-fwd-watch-status/1`, with exactly these fields:

- `checked_at`: when the watcher ran, UTC, to the second.
- `unit`: the unit that was checked.
- `unit_active`: `true` when systemd reports `ActiveState=active`.
- `inactive_reason`: `null` while the unit is active, otherwise one of the values below.
- `systemd`: `ActiveState`, `SubState`, `Result`, `ExecMainStatus` and `NRestarts`, as systemd reported them.
- `last_heartbeat`: the later of the newest `decision` record and the newest `snapshot` record, or `null`.
- `status_line_today`: `true` when today's 08:00 point has a `decision` record in the ledger.
- `snapshot_age_hours`: the age of the newest `snapshot` record, to 0.1 hour, or `null`.
- `stopped`: `null`, or `{"cause", "at"}` from the ledger's `stopped` record.
- `last_position_usd`: the position after the stop if there is a `stopped` record, else the newest snapshot's.
- `failing_checks`: the checks that failed on this run, from the list below.
- `stood_down`: `true` once the ledger has a `stopped` record and the last position is 0.

`inactive_reason` is one of:

- `stopped-by-runner`: the ledger has a `stopped` record and the unit exited 0.
- `failed`: the unit failed and was not restarted.
- `start-limit-hit`: `Result` is `start-limit-hit`, the unit hit its limit of 5 starts an hour.
- `stopped-by-operator`: the unit is inactive, exited 0 or was stopped, and the ledger has no `stopped` record.
- `not-loaded`: the unit is not installed.
- `unknown`: anything else, for example a unit that is restarting. Read the raw `systemd` fields.

`failing_checks` holds these ids:

- `unit-inactive`: the unit is not active.
- `no-status-today`: it is 08:15 UTC or later and the ledger has no `decision` record for today's 08:00 point.
- `snapshot-stale`: the newest `snapshot` record is 25 hours old or more, or there is none after point 0.

Nothing is due before the ledger's point 0, so a runner started a day early raises nothing.

**Where the daily check reads.** The runner's `STATUS` line goes to the unit's journal, and the watcher reads only the
ledger and the unit's state. The runner writes a `decision` record for every daily point, also for a hold or a skip,
and writes the `STATUS` line after it. So `status_line_today` is read from the ledger's `decision` record for the day.
The 25-hour check reads the newest `snapshot` record.

**Standing down.** When `stood_down` is `true`, the watcher keeps writing the file and writes no `ALERT`. The ids in
`failing_checks` stay truthful, so after a stop they list the checks that no longer pass. Read `stood_down` and
`stopped` first.

## Tests

`__tests__/forward.carry-watch.unit.test.js` fakes `systemctl` and the clock, and
`__tests__/forward.carry-units.unit.test.js` parses these templates. Neither starts a unit or calls the network.
