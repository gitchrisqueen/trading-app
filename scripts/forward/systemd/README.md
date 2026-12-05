# Carry paper test: unit templates and the liveness watcher

Templates for the systemd user units that run the funding-carry paper test, and the watcher that checks the runner is
alive. The test itself is pre-registered in
[`docs/go-no-go/forward-test-carry-testnet.md`](../../../docs/go-no-go/forward-test-carry-testnet.md): section 6
(operations) and section 9, items 7 and 8, describe what is here. The runner places no order and holds no key, and so do
the units: there is no `EnvironmentFile=` in any of them, and none may be added.

- `carry-fwd-paper.service`: the runner. `Restart=on-failure`, 60 s between starts, at most 5 starts an hour.
  Sandboxed as section 9, item 7 lists: `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=tmpfs` with the
  checkout bound read-only and the state folder bound read-write, `PrivateTmp`, `ReadWritePaths=` the state folder,
  `RestrictAddressFamilies=AF_INET AF_INET6` and an empty `CapabilityBoundingSet=`. It sets the four variables of
  section 5.1 and no other.
- `carry-fwd-watch.service`: the watcher, a one-shot run of `scripts/forward/carry-watch.js`, with the same sandbox
  except that the ledger folder is `ReadOnlyPaths=` and it may write to the status folder only. It allows `AF_UNIX`
  and no network family, because `systemctl --user` talks to the user manager over a unix socket.
- `carry-fwd-watch.timer`: runs the watcher at 08:15 UTC and then at minute 15 of every hour.
- `carry-fwd-watch.service.d/10-paths.conf.example`: the drop-in that sets the three variables of the watcher.

Every `<PLACEHOLDER>` is replaced in a private copy of the file. No host name, path or alert channel is written in this
repository.

## Install

Work in a dedicated clean checkout at the forward frozen commit, and install from the lockfile:

```bash
npm ci --ignore-scripts
```

Copy the templates into your user unit folder (`<USER_UNIT_DIR>`, normally `.config/systemd/user` under the home
folder) and replace the placeholders in the copies. Install the watcher's drop-in as
`<USER_UNIT_DIR>/carry-fwd-watch.service.d/10-paths.conf`, without the `.example` suffix. Create the state folder and
the status folder first: a missing `BindPaths=` folder fails the start. The state folder stays empty until the runner
writes the first line of its ledger.

- `<WATCH_STATE_DIR>` must be its own folder, outside the checkout, outside `<STATE_DIR>` and outside `<SCRATCH>`. The
  watcher writes into it every hour. A file in the checkout fails the clean-checkout test of OF4, and a file in the
  state folder fails the empty-state-folder check.
- The **kill-switch path** of the runner config must lie inside the state folder. `ProtectHome=tmpfs` hides every other
  path under the home folder, so a kill-switch file elsewhere would read as "no such file" for the whole attempt.
- The units run `/usr/bin/env node`, so `node` must be on the user manager's `PATH`. If it is not, put the absolute path
  of `node` in the private copy of `ExecStart=`. If `node` lives under the home folder, bind its folder read-only too.
- Lingering lets the units run and survive a reboot with no login session: `loginctl enable-linger <user>`. Check it
  with `loginctl show-user <user> -p Linger`, which must print `Linger=yes`.
- Keep the scratch folder of the rehearsal out of the system temporary folders (the units have `PrivateTmp=yes`) and
  outside the checkout. Under the home folder it is only visible if it is bound, as step 2 and step 4 do.
- **Do not enable `carry-fwd-paper.service` for a real attempt until #339 has merged** and the forward frozen
  commit holds it. Until then the runner has no risk limits, no kill-switch check while it runs (only at start), no
  stop procedure, and it does not compare `TRADING_KILL_SWITCH_FILE` with the config's kill-switch path. The forward
  frozen commit is taken only once every section 9 item has merged, #339 included.
- The runner unit's `ExecStartPre=` runs `git status --porcelain` in the checkout and fails the start on any output
  (the clean-checkout part of OF4). `git` must be on the user manager's `PATH`, and the checkout must hold no
  modified or untracked file that `.gitignore` does not cover: `npm ci` writes only `node_modules/`, which it covers.
- After every edit of a unit, a drop-in or the timer, run `systemctl --user daemon-reload`. Without it the running
  manager keeps the old values.

## Run order

The order is the one of section 6, so that the watcher is proved on a rehearsal unit before the real attempt and never
alerts on the real attempt's empty ledger. The checks of section 6 that need no unit (reproduction, public data, point
0, host, frozen state, kill switch) come first and are not repeated here. The state-folder check comes last.

1. Install as above on the forward frozen commit. Leave `CARRY_FWD_POINT0` out of the real unit (delete that line or
   comment it out), because point 0 does not exist before the freeze PR merges. The real unit is not enabled until
   step 10: an enabled unit would start at the reboot of step 3, refuse to run without point 0, and use up its start
   limit. Do not enable the timer.
2. Make the rehearsal unit, `carry-fwd-rehearsal.service`: a copy of `carry-fwd-paper.service` whose `ExecStart=` adds
   `--scratch-state <SCRATCH>`, with `BindPaths=` and `ReadWritePaths=` set to the scratch folder (not the state
   folder) and a throwaway valid `CARRY_FWD_POINT0` at least 7 days after the day of the check, not before
   2026-12-09 08:00 UTC. Run `systemctl --user daemon-reload`.
3. Enable and start the rehearsal unit, then reboot the host with no login session:
   `systemctl --user enable --now carry-fwd-rehearsal.service`. After the reboot,
   `systemctl --user is-active carry-fwd-rehearsal.service` prints `active`, its journal shows the runner waiting
   for its point 0, and `systemctl --user is-enabled carry-fwd-paper.service` does not print `enabled`.
4. Point the watcher at the rehearsal unit with a second drop-in, `20-rehearsal-bind.conf`, in the watcher's drop-in
   folder. A later drop-in wins, so it repeats the three variables and adds the binds. The status file must lie in
   `<WATCH_STATE_DIR>`, the only writable folder:

   ```ini
   [Service]
   Environment=CARRY_FWD_WATCH_UNIT=carry-fwd-rehearsal.service
   Environment=CARRY_FWD_WATCH_LEDGER=<SCRATCH>/ledger.jsonl
   Environment=CARRY_FWD_WATCH_STATUS=<WATCH_STATE_DIR>/carry-fwd-watch-status.json
   BindReadOnlyPaths=<SCRATCH>
   ReadOnlyPaths=<SCRATCH>
   ```

   Then run `systemctl --user daemon-reload` and `systemctl --user enable --now carry-fwd-watch.timer`. The scratch
   ledger must hold its POINT0 line first. Enabling the timer may run one catch-up check at once, which is expected.
   Read the next run with `journalctl --user -u carry-fwd-watch.service --since <time>` and `cat` the status file: the
   journal shows no `ALERT`, the status file shows `unit_active: true`, and its `systemd.ActiveState` is `active`, not
   `null`. A `null` there means the watcher cannot reach the user manager (see the comment in the unit). A watcher that
   cannot see the scratch folder writes `ledger-unreadable` instead: fix the bind before going on.
5. Stop the rehearsal unit with `systemctl --user stop carry-fwd-rehearsal.service`. The timer fires at minute 15 of
   the hour, so wait up to an hour. The watcher's journal then shows one `ALERT` line, and the status file shows
   `unit_active: false`, `inactive_reason: "stopped-by-operator"` and `failing_checks: ["unit-inactive"]`.
6. Disable the timer and remove the rehearsal drop-in first, so that no run starts against a folder that is gone:
   `systemctl --user disable --now carry-fwd-watch.timer`, delete `20-rehearsal-bind.conf`, then
   `systemctl --user daemon-reload`. `systemctl --user list-timers carry-fwd-watch.timer` must list nothing.
7. Remove the rehearsal unit and its leftovers: `systemctl --user disable --now carry-fwd-rehearsal.service`, delete its
   unit file, `systemctl --user daemon-reload`, `systemctl --user reset-failed carry-fwd-rehearsal.service`, and trash
   the scratch folder, the rehearsal's status file and its `.alerts.json` dedup record.
8. Check the restored values: `systemctl --user cat carry-fwd-watch.service` shows the real unit and ledger and no
   rehearsal drop-in. Then run the state-folder check of section 6, the last check, on the real attempt's config with a
   throwaway `CARRY_FWD_POINT0` set in the shell only, never in the unit:
   `CARRY_FWD_EXPECTED_COMMIT=<commit> CARRY_FWD_CONFIG_SHA256=<sha> TRADING_KILL_SWITCH_FILE=<kill-switch path>
   CARRY_FWD_POINT0=<throwaway> node scripts/forward/carry-paper.js --preflight`, in the checkout. It must refuse if
   the state folder is not empty, and it writes nothing. At this point the folder is empty, so a pass is exit code 0
   with every start check printed; the state folder must still be empty afterwards. (`TRADING_KILL_SWITCH_FILE` is
   not read by the runner until #339 adds its comparison with the config's kill-switch path.)
9. Run the freeze: open the freeze PR and merge it. Repeat the state-folder check of step 8 with the real
   `CARRY_FWD_POINT0` and record its output as a comment on the freeze PR.
10. Once the forward frozen commit holds #339 (see Install), set `CARRY_FWD_POINT0` in the real unit, enable it and
    the timer. Run `systemctl --user daemon-reload`, then
    `systemctl --user enable --now carry-fwd-paper.service`, check that it waits for point 0, and then run
    `systemctl --user enable --now carry-fwd-watch.timer`. After point 0's 08:20 UTC, the next hourly status file must
    show `status_line_today: true` and a `last_heartbeat` that is not `null`. If it does not, the ledger path in the
    drop-in is wrong, or the runner missed its decision: read the unit's journal as well.

If a step before step 10 fails halfway, stop the unit, run `systemctl --user reset-failed <unit>`, and make sure the
scratch folder (or, for a check that never started the real unit, the state folder) is empty again before trying the
step once more: the runner refuses to create a ledger where one exists. **Once the real unit has started in step 10,
never empty or edit the state folder.** Stop the unit and follow section 3.3 of the pre-registration: a new attempt
needs a new freeze PR, a new empty state folder and a new kill-switch path, and the old folder stays as the record.

Step 5 expects the scratch ledger to hold no `stopped` record, so the watcher does not stand down. The rehearsal's
point 0 is in the future, so the two ledger checks do not apply to it.

## What the watcher reads and writes

- **Reads:** `systemctl --user show <unit>` and the ledger, read only. It holds no key and makes no network call.
- **Configuration:** `CARRY_FWD_WATCH_UNIT`, `CARRY_FWD_WATCH_LEDGER` (the path of `ledger.jsonl`, or of its folder) and
  `CARRY_FWD_WATCH_STATUS` (an absolute path). It refuses to run without all three.
- **Writes:** the status file, rewritten on every run (a temporary file in the same folder, then a rename; mode 0600),
  and a small dedup record next to it, `<status file>.alerts.json`.
- **`ALERT` lines:** `ALERT | carry-fwd-watch | <what> | <next action>` on standard error, so in the unit's journal. One
  per distinct failure per UTC day. Nothing is posted anywhere else.

Two differences from the text of section 6, both from the alerting decision recorded on issue #340. The watcher posts to
no channel, so it has no credential, no `LoadCredential=` and no network family; its status file, read once a day, is
what reports a stop. And it stands down only when the ledger holds a `stopped` record **and** the position after the
stop is 0: a stop that left a position open keeps alerting, because the evaluation must close that position.
- **Unreadable ledger:** a wrong ledger path, a folder not bound into the unit or any read error but "no file yet"
  writes one `ledger-unreadable` `ALERT` a day. It is an alert only, not a failing-check id. A record with a time out
  of range or more than 5 minutes ahead of the clock is skipped.
- **Exit code:** 0 after a run, whatever it found; 1 when a state file could not be written
  or the run failed (it then writes one `ALERT` line); 2 for a bad configuration. The unit is killed after 120 s.

## The status file

The status file is the only channel by which a stop is reported, and it is read once a day. **Check `checked_at`
first.** A missing file, or a `checked_at` more than 2 hours old, means the watcher is dead (the timer is off, or a run
died before it wrote), and the reader reports that before reading any other field.

One JSON object, schema `carry-fwd-watch-status/1`, with exactly these fields:

- `checked_at`: when the watcher ran, UTC, to the second.
- `unit`: the unit that was checked.
- `unit_active`: `true` when systemd reports `ActiveState=active`.
- `inactive_reason`: `null` while the unit is active, otherwise one of the values below.
- `systemd`: `ActiveState`, `SubState`, `Result`, `ExecMainStatus` and `NRestarts`, as systemd reported them.
- `last_heartbeat`: the later of the newest `decision` record and the newest `snapshot` record, or `null`.
- `status_line_today`: `true` when today's 08:00 point has a `decision` record in the ledger, else `false`. It is
  `false` until that record is written, and before point 0: only `failing_checks` says whether that is a failure.
- `snapshot_age_hours`: the age of the newest `snapshot` record, to 0.1 hour, or `null`.
- `stopped`: `null`, or `{"cause", "at"}` from the ledger's `stopped` record. `cause` is one of `RL1`, `RL2`, `RL4`,
  `RL5`, `OF1` to `OF6`, `end`, `owner`, `operator:RL1`, `operator:RL2`, `operator:RL4`, `operator:RL5` or
  `operator:OF1` to `operator:OF6` (section 3.4). Any other text in the ledger is written as `unrecognised`.
- `last_position_usd`: the position after the stop if there is a `stopped` record, else the newest snapshot's.
- `failing_checks`: the checks that failed on this run, from the list below.
- `stood_down`: `true` once the ledger has a `stopped` record and the last position is 0.

`inactive_reason` is one of:

- `stopped-by-runner`: the ledger has a `stopped` record and the unit exited 0.
- `failed`: the unit failed and was not restarted.
- `start-limit-hit`: `Result` is `start-limit-hit`, the unit hit its limit of 5 starts an hour.
- `stopped-by-operator`: the unit is inactive, exited 0 or was stopped (`systemctl stop` ends it with signal 15, which
  systemd counts as success), and the ledger has no `stopped` record.
- `not-loaded`: the unit is not installed.
- `unknown`: anything else, for example a unit that is restarting. Read the raw `systemd` fields.

`failing_checks` holds these ids:

- `unit-inactive`: the unit is not active. Checked at every run, before point 0 too.
- `no-status-today`: it is after 08:20 UTC on a day that is point 0 or later, and the ledger has no `decision` record
  for today's 08:00 point.
- `snapshot-stale`: the newest `decision` or `snapshot` record is 25 hours old or more. A point 0 with no record after
  it counts as stale 20 minutes after the point.

**Before point 0.** Section 3.1 has the runner write nothing but the POINT0 line before point 0. So the two ledger
checks apply only at or after the POINT0 time read from the ledger's first line, and only the unit is checked before
it. With no readable first line (no ledger yet) no point 0 is known, so the same holds. A rehearsal or a real unit
that starts days early never alerts on age or on a missing decision. `snapshot_age_hours` is `null` until a snapshot
exists.

**Where the daily check reads.** The runner's `STATUS` line goes to the unit's journal, and the watcher reads only the
ledger and the unit's state. Section 5.3 has the runner write one `decision` record at every daily point from point 0,
for a trade, a hold and a skipped day, by 08:03 and before the `STATUS` line. So today's `decision` record is the
ledger's proof of today's `STATUS`. A day with no decision record is a missed day (OF1) and alerts once, which is
intended. At the end point P the runner makes no decision: it writes the `stopped` record with cause `end`, and the
watcher stands down if the position is flat.

**Standing down.** When `stood_down` is `true`, the watcher keeps writing the file and writes no `ALERT`. The ids in
`failing_checks` stay truthful, so after a stop they list the checks that no longer pass. Read `stood_down` and
`stopped` first.

## Tests

`__tests__/forward.carry-watch.unit.test.js` fakes `systemctl` and the clock, and
`__tests__/forward.carry-units.unit.test.js` parses these templates. Neither starts a unit or calls the network.
