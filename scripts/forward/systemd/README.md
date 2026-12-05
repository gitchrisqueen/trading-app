# Carry paper test: unit templates and the liveness watcher

Templates for the systemd user units that run the funding-carry paper test, and the watcher that checks the runner is
alive. The test itself is pre-registered in
[`docs/go-no-go/forward-test-carry-testnet.md`](../../../docs/go-no-go/forward-test-carry-testnet.md): section 6
(operations) and section 9, items 7 and 8, describe what is here. The runner places no order and holds no key, and so do
the units: there is no `EnvironmentFile=` in any of them, and none may be added.

- `carry-fwd-paper.service`: the runner. `Restart=on-failure`, 60 s between starts, at most 5 starts an hour.
  Sandboxed as section 9, item 7 lists: `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=tmpfs` with the
  checkout bound read-only and the state folder bound read-write, `PrivateTmp`, `ReadWritePaths=` the state folder,
  `RestrictAddressFamilies=AF_INET AF_INET6`, `SystemCallFilter=@system-service` and `UnsetEnvironment=` for every
  proxy, `NODE_OPTIONS` and TLS override variable the reader refuses. It starts `node` by an absolute path
  (`<NODE_PATH>`) and sets the four variables of section 5.1 and no other. It has no `CapabilityBoundingSet=`: a
  user manager is unprivileged, and with that line (even empty) the start fails with exit status 218/CAPABILITIES,
  as a scratch user unit showed on systemd 255. `NoNewPrivileges=yes` leaves the process nothing to drop.
- `carry-fwd-watch.service`: the watcher, a one-shot run of `scripts/forward/carry-watch.js`, with the same sandbox
  except that the ledger folder is `ReadOnlyPaths=` and it may write to the status folder only. It allows `AF_UNIX`
  and no network family, because `systemctl --user` talks to the user manager over a unix socket.
- `carry-fwd-watch.timer`: runs the watcher at 08:15 UTC and then at minute 15 of every hour.
- `carry-fwd-watch.service.d/10-paths.conf.example`: the drop-in that sets the four variables of the watcher.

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
the status folder first: a missing `BindPaths=` folder fails the start. The state folder holds nothing until the
runner writes the POINT0 line of its ledger.

- `<WATCH_STATE_DIR>` must be its own folder, outside the checkout, outside `<STATE_DIR>` and outside `<SCRATCH>`. The
  watcher writes into it every hour. A file in the checkout fails the clean-checkout test of OF4, and a file in the
  state folder fails the empty-state-folder check.
- The **kill-switch path** of the runner config must lie inside the state folder. `ProtectHome=tmpfs` hides every other
  path under the home folder, so a kill-switch file elsewhere would read as "no such file" for the whole attempt.
- Both units start `node` by the absolute path in `<NODE_PATH>`: put the output of `command -v node` there, as the
  unit's user. If `node` lives under the home folder, bind its folder read-only too.
- The dedicated checkout must be a **plain clone**, never a git worktree. A worktree's `.git` is a file that points
  outside the checkout, and the runner's read of the commit cannot follow it inside the sandbox, so the runner stops
  at its first start. The checkout's git configuration must also set no `core.fsmonitor`, not even `false` (the check
  sees the checkout's and the system's configuration; the sandbox hides the home folder's): it names a program that
  git runs on every `git status`. Both are the first `ExecStartPre=` line, which fails the start with one `ALERT` line
  and no ledger record before the status check can run anything.
- Lingering lets the units run with no login session and start again at boot: `loginctl enable-linger <user>`. Check
  it with `loginctl show-user <user> -p Linger`, which must print `Linger=yes`.
- Keep the scratch folder of the rehearsal out of the system temporary folders (the units have `PrivateTmp=yes`) and
  outside the checkout. Under the home folder it is only visible if it is bound, as step 2 and step 4 do.
- **The forward frozen commit must hold #339** (merged in PR #374): the risk limits, the kill-switch check every
  5 minutes while the runner runs, the stop procedure, and the start check of `TRADING_KILL_SWITCH_FILE`. The runner
  reads `TRADING_KILL_SWITCH_FILE` at every start and refuses to start, with one `ALERT` line and exit 1, when it is
  unset or is not the config's kill-switch path (an absolute path under the home folder). Only `--scratch-state`
  skips that check, because it moves the kill-switch path into the scratch folder. So `--preflight` without
  `--scratch-state` also needs `TRADING_KILL_SWITCH_FILE` set to the config's kill-switch path.
- **A stop can wait up to about 30 minutes for its stop bar.** When it has a paper position to close, the runner
  prints one `ALERT | carry-fwd | stop pending | waiting for the stop bar (cause <c>) | do not stop the unit` line as
  the wait starts, then writes the close, the stop snapshot and `stopped`, and exits 0. Leave the unit running until
  then. A `systemctl --user stop` during the wait ends the runner with no `stopped` record; the evaluation then closes
  the position notionally, as section 3.4 says for a ledger with an open position and no `stopped` record.
  `systemctl --user stop` does not wait for a pending stop bar. It sends `SIGTERM` at once, and the runner has no
  handler for it, so it ends there. The unit sets no `TimeoutStopSec=`, so the manager's default stop timeout of 90 s
  applies: that is only the longest systemd waits before it sends `SIGKILL`, never a wait for the stop bar.
- The runner unit's second `ExecStartPre=` runs `git status --porcelain` in the checkout and fails the start on any
  output (the clean-checkout part of OF4). `git` must be on the user manager's `PATH` and not under the home folder,
  which the sandbox hides, and the checkout must hold no modified or untracked file that `.gitignore` does not cover:
  `npm ci` writes only `node_modules/`, which it covers. A failed `ExecStartPre=` writes no ledger record. The watcher
  reports it as `start-condition-failed` while the unit waits to restart (systemd restarts it by itself every 60 s
  once the checkout is restored), and as `start-limit-hit` once five starts have failed.
- **The user journal must be persistent.** The `ALERT` and `STATUS` lines are read from `journalctl --user`, and a
  volatile journal loses them at a reboot. Set `Storage=persistent` in the journal configuration (or keep `auto` with
  the journal folder present). The persistent journal lives in `/var/log/journal`; a volatile one lives only in
  `/run/log/journal`. Step 3 checks it with `test -d /var/log/journal`, with no reboot. Reading a user unit's journal
  needs no group where the journal is persistent and per-user. If `journalctl --user` says that no journal files were
  opened for lack of permission, add the user to the `systemd-journal` group and log in again.
- **`After=network-online.target` does nothing in a user manager**, which has no such target to wait for. A start at
  boot can race the network: the runner's first read fails, it exits 1, and `RestartSec=60` allows five tries in
  about four minutes before the start limit of 5 starts an hour stops the unit. The static check of step 3 cannot
  rule this out, and the host is never rebooted to test it: it is an accepted risk (section 6). After a real boot
  the watcher reports it as `failed` or `start-limit-hit`; recover as the section on the start limit below says.
- **DNS under `RestrictAddressFamilies=AF_INET AF_INET6`:** this is enough where the resolver is reached over UDP (a
  stub resolver at a loopback address; a scratch unit with this sandbox resolved and read the public host that way).
  A host whose resolver is a unix socket shows a name-resolution error in the runner's journal at the first start: add
  `AF_UNIX` to `RestrictAddressFamilies=` in the private copy.
- `SystemCallFilter=@system-service` was run with `node`, `git` and a public read in a scratch unit with this sandbox,
  and nothing was refused. If a later `node` or `git` update is killed by `SIGSYS`, read the journal, and do not
  loosen the filter without a reviewed change.
- After every edit of a unit, a drop-in or the timer, run `systemctl --user daemon-reload`. Without it the running
  manager keeps the old values.

## Run order

The order is the one of section 6, so that the watcher is proved on a rehearsal unit before the real attempt and never
alerts on the real attempt's empty ledger. The checks of section 6 that need no unit (reproduction, public data, point
0, host, frozen state, kill switch) come first and are not repeated here. The state-folder check comes last.

**The host is never rebooted for this test**: it runs other live services. Section 6 replaces the reboot with the
static boot-readiness check of step 3.

**The watcher timer, stated once.** `carry-fwd-watch.timer` stays disabled from the install on. Step 4 enables it,
only for the watcher check on the rehearsal unit. Step 6 disables it again. Step 10 enables it for the last time, and
only after the real unit has started. No other step of this order enables it (the section on a new attempt, below,
repeats the same rule).

1. Install as above on the forward frozen commit. Leave `CARRY_FWD_POINT0` out of the real unit (delete that line or
   comment it out), because point 0 does not exist before the freeze PR merges. The real unit is not enabled until
   step 10: an enabled unit would start at any boot of the host (lingering), refuse to run without point 0, and use
   up its start limit. The timer stays disabled until step 4, as stated above.
2. Make the rehearsal unit, `carry-fwd-rehearsal.service`: a copy of `carry-fwd-paper.service` whose `ExecStart=` adds
   `--scratch-state <SCRATCH>`, with `BindPaths=` and `ReadWritePaths=` set to the scratch folder (not the state
   folder; `--scratch-state` also moves the kill-switch path into it) and a throwaway valid `CARRY_FWD_POINT0` at least
   7 days after the day of the check, not before 2026-12-09 08:00 UTC. Run `systemctl --user daemon-reload`.
3. Enable and start the rehearsal unit: `systemctl --user enable --now carry-fwd-rehearsal.service`. Check that
   `systemctl --user is-active carry-fwd-rehearsal.service` prints `active`, that `systemctl --user is-enabled
   carry-fwd-rehearsal.service` prints `enabled`, that its journal shows the runner waiting for its point 0, and that
   `systemctl --user is-enabled carry-fwd-paper.service` does not print `enabled`. Then run the **static boot-readiness
   check** of section 6, with no reboot. Each command has one pass output; run them on the private copies, with the
   placeholders replaced:
   - lingering: `loginctl show-user <user> -p Linger` prints `Linger=yes`;
   - enablement: `systemctl --user cat carry-fwd-paper.service` and `systemctl --user cat carry-fwd-rehearsal.service`
     show `WantedBy=default.target` under `[Install]`. The timer's half (`WantedBy=timers.target`, and `is-enabled`
     printing `enabled`) is checked in step 4, because the timer is still disabled here. The watcher service has no
     `[Install]` section: it runs only from the timer;
   - no boot-failing condition: `grep -nE '^(Condition|Assert)' <the unit and timer files>` prints nothing. The real
     start conditions are the runner unit's two `ExecStartPre=` lines: the checkout is a plain clone (see Install), and
     `git -C <CHECKOUT> status --porcelain` prints nothing;
   - every folder named in `BindPaths=`, `BindReadOnlyPaths=`, `ReadWritePaths=` and `ReadOnlyPaths=` exists:
     `test -d <folder>` for each, and `test -d "${XDG_RUNTIME_DIR}/systemd"` for the watcher's `%t/systemd`;
   - `systemd-analyze --user verify <the unit files>` prints nothing except the notice that `network-online.target`
     does not exist in a user manager;
   - the journal is persistent: `test -d /var/log/journal`.

   This check does not rule out the boot network race (see Install), which is an accepted risk. A real reboot during
   the test is covered by the watcher's first run after the boot: the timer has `Persistent=true`, and that run
   writes `unit_active: false` and the `inactive_reason` if the runner did not come back.
4. Point the watcher at the rehearsal unit with a second drop-in, `20-rehearsal-bind.conf`, in the watcher's drop-in
   folder. A later drop-in wins, so it repeats the three paths and adds the binds (`CARRY_FWD_WATCH_SELF_UNIT` stays
   as `10-paths.conf` sets it). The status file must lie in
   `<WATCH_STATE_DIR>`, the only writable folder:

   ```ini
   [Service]
   Environment=CARRY_FWD_WATCH_UNIT=carry-fwd-rehearsal.service
   Environment=CARRY_FWD_WATCH_LEDGER=<SCRATCH>/ledger.jsonl
   Environment=CARRY_FWD_WATCH_STATUS=<WATCH_STATE_DIR>/carry-fwd-watch-status.json
   BindReadOnlyPaths=<SCRATCH>
   ReadOnlyPaths=<SCRATCH>
   ```

   Then run `systemctl --user daemon-reload` and `systemctl --user enable --now carry-fwd-watch.timer`: the first
   enable of the timer. The scratch ledger must hold its POINT0 line first. Enabling the timer may run one catch-up
   check at once, which is expected. Now run the timer's half of step 3's check: `systemctl --user cat
   carry-fwd-watch.timer` shows `WantedBy=timers.target`, and `systemctl --user is-enabled carry-fwd-watch.timer`
   prints `enabled`.
   Read the next run with `journalctl --user -u carry-fwd-watch.service --since <time>` and `cat` the status file: the
   journal shows no `ALERT`, the status file shows `unit_active: true`, and its `systemd.ActiveState` is `active`, not
   `null`. A `null` there means the watcher cannot reach the user manager (see the comment in the unit). A watcher that
   cannot see the scratch folder writes `ledger-unreadable` instead: fix the bind before going on. Check the journal
   archive too: the status file has a `journal_cursor` that is not `null` (the rehearsal unit has written to its
   journal), the journal shows no `ALERT` that names `journal-archive`, and `<WATCH_STATE_DIR>/journal-archive.log`
   exists with mode 0600 as soon as the rehearsal unit has logged a `STATUS` or `ALERT` line. A `journalctl failed`
   `ALERT`, or a `null` cursor after the unit has run for an hour, means the watcher cannot read the user journal.
   Run `journalctl --user -u <runner unit> -n 5` as the unit's user, outside the sandbox. If that works, the sandbox
   hides the journal: bind the journal folder read-only in the private copy of `carry-fwd-watch.service`, as
   `BindReadOnlyPaths=/var/log/journal`, or `BindReadOnlyPaths=/run/log/journal` when the journal is volatile (a
   volatile journal also fails step 3's check; make it persistent first). If it says no journal files were opened,
   add the user to the `systemd-journal` group. Then repeat this step.

   The rehearsal runner may log nothing that the archive keeps before its point 0, so put a line into its journal on
   purpose: add `ExecStartPre=/usr/bin/env sh -c 'echo "ALERT | carry-fwd | rehearsal probe | ignore" >&2'` to the
   private rehearsal copy of the runner unit, run `systemctl --user daemon-reload` and restart the rehearsal unit. After
   the next watcher run, `journal-archive.log` must exist with mode 0600 and hold the probe line at least once (a
   duplicate is possible after a crash; a line is never lost).
   **The probe line must never reach the real unit.** Add it to the rehearsal copy only, never to
   `carry-fwd-paper.service`, and never make the real unit from the rehearsal copy. In the real unit it would put a
   false `ALERT` into the real attempt's journal and archive at every start. Step 7 deletes it with the rehearsal unit,
   and step 8 checks that the real unit does not hold it.
5. Stop the rehearsal unit with `systemctl --user stop carry-fwd-rehearsal.service`. The timer fires at minute 15 of
   the hour, so wait up to an hour. The watcher's journal then shows one `ALERT` line, and the status file shows
   `unit_active: false`, `inactive_reason: "stopped-by-operator"` and `failing_checks: ["unit-inactive"]`. The next
   run also resumes the journal archive from its cursor: the archive keeps its earlier lines, and the probe line of
   step 4 still appears at least once (a duplicate is possible after a crash; a line is never lost). The watcher's own
   `ALERT | carry-fwd-watch | unit-inactive: ...` line is archived by the run after the one that wrote it, from the
   same cursor.
6. Disable the timer (it stays disabled until step 10) and remove the rehearsal drop-in first, so that no run starts
   against a folder that is gone:
   `systemctl --user disable --now carry-fwd-watch.timer`, delete `20-rehearsal-bind.conf`, then
   `systemctl --user daemon-reload`. `systemctl --user list-timers carry-fwd-watch.timer` must list nothing.
7. Remove the rehearsal unit and its leftovers: `systemctl --user disable --now carry-fwd-rehearsal.service`, delete its
   unit file, `systemctl --user daemon-reload`, `systemctl --user reset-failed carry-fwd-rehearsal.service`, and trash
   the scratch folder, the rehearsal's status file, its `.alerts.json` dedup record and its `journal-archive.log`.
8. Check the restored values: `systemctl --user cat carry-fwd-watch.service` shows the real unit and ledger and no
   rehearsal drop-in, and `systemctl --user cat carry-fwd-paper.service` holds no `rehearsal probe` line and no
   `--scratch-state`. Then run the state-folder check of section 6, the last check, on the real attempt's config with a
   throwaway `CARRY_FWD_POINT0` set in the shell only, never in the unit:
   `CARRY_FWD_EXPECTED_COMMIT=<commit> CARRY_FWD_CONFIG_SHA256=<sha> TRADING_KILL_SWITCH_FILE=<kill-switch path>
   CARRY_FWD_POINT0=<throwaway> node scripts/forward/carry-paper.js --preflight`, in the checkout. It must refuse if
   the state folder is not empty, and it writes nothing. At this point the folder is empty, so a pass is exit code 0
   with every start check printed; the state folder must still be empty afterwards. (`TRADING_KILL_SWITCH_FILE` must
   be the config's kill-switch path, or the preflight is refused before point 0 is checked.)
9. Run the freeze: open the freeze PR and merge it. Repeat the state-folder check of step 8 with the real
   `CARRY_FWD_POINT0` and record its output as a comment on the freeze PR.
10. Once the forward frozen commit holds #339 (see Install), set `CARRY_FWD_POINT0` in the real unit, then enable
    and start it: run `systemctl --user daemon-reload`, then `systemctl --user enable --now carry-fwd-paper.service`,
    and check that it waits for point 0. Only then enable the timer, for the last time: `systemctl --user enable --now
    carry-fwd-watch.timer`. Record, with the start evidence, `systemctl --user is-enabled carry-fwd-paper.service
    carry-fwd-watch.timer` printing `enabled` twice and `loginctl show-user <user> -p Linger` printing `Linger=yes`
    (section 6). After point 0's 08:20 UTC, the next hourly status file must
    show `status_line_today: true` and a `last_heartbeat` that is not `null`. If it does not, the ledger path in the
    drop-in is wrong, or the runner missed its decision: read the unit's journal as well.

For a new attempt, see the section on it below. For a unit that will not start, see "Recovery after
start-limit-hit" and "Rollback".

If a step before step 10 fails halfway, stop the unit, run `systemctl --user reset-failed <unit>`, and make sure the
scratch folder (or, for a check that never started the real unit, the state folder) is empty again before trying the
step once more: the runner refuses to create a ledger where one exists. **Once the real unit has started in step 10,
never empty or edit the state folder.** Stop the unit and follow section 3.3 of the pre-registration: a new attempt
needs a new freeze PR, a new empty state folder and a new kill-switch path, and the old folder stays as the record.

Step 5 expects the scratch ledger to hold no `stopped` record, so the watcher does not stand down. The rehearsal's
point 0 is in the future, so the two ledger checks do not apply to it.

## Recovery after start-limit-hit

The runner unit stops after 5 starts in an hour (`StartLimitBurst=5`, `StartLimitIntervalSec=3600`). This happens after
a long outage of the public read (each start spends up to 300 s on the restart read and exits 1) or after a slow boot.
`systemctl --user status carry-fwd-paper.service` shows `failed` with `start-limit-hit`.

**What the watcher reports in that state:** `unit_active` is `false`, `inactive_reason` is `start-limit-hit`,
`failing_checks` holds `unit-inactive`, and one `ALERT` line a day names it. From 08:20 UTC on a day after point 0 it
also reports `no-status-today` once the decision is missed, and a second missed day stops the attempt as OF1.

**Recover only when the ledger holds no `stopped` record.** Read the stopped record first: with one, the attempt is
over, the status file says `stopped-by-runner`, and the next step is a new attempt, never a start of this unit.
Without one:

1. Read `journalctl --user -u carry-fwd-paper.service --since "2 hours ago"` and make sure the cause is gone (the
   public host answers, the checkout is clean) **and that the journal shows no stop of the runner**. An OF2 or OF3
   stop writes no ledger record, nor may an OF4 found at start, so the ledger alone cannot tell you: any `ALERT` line
   that names OF2 or OF3, or an OF4 line whose next action is `the attempt stops as OF4`, means a new attempt
   (section 3.3), not `reset-failed` and a start (one exception: "Runner exits 0 without a stopped record").
2. Run `systemctl --user reset-failed carry-fwd-paper.service`. This clears the failed state and the start counter.
3. Run `systemctl --user start carry-fwd-paper.service`.
4. Check `systemctl --user is-active carry-fwd-paper.service` prints `active`, and that the journal shows the restart
   `ALERT` and the runner waiting for its next point. The next hourly status file shows `unit_active: true` and
   `inactive_reason: null`. A day the runner missed while it was down stays in the ledger, and the status file counts
   it in `missed_points`.

A unit that was down for two or more daily points stops itself at its next start with cause `OF1` (the runner records
the late misses, and the second one stops it, section 3.3). That is expected, not a failed recovery: read the stopped
record, and the next step is a new attempt. If the unit fails again at once without a stop, do not repeat the loop:
read the journal, and follow section 3.3. A record of `stopped` shows in the status file as `stopped`, and in
`ledger.jsonl` as the line with `"kind":"stopped"`.

## Runner exits 0 without a stopped record

The runner exits 0 after every stop, so `Restart=on-failure` never starts a stopped attempt again (#371). Three
`ALERT` lines mean the unit is inactive and will not restart by itself, with or without a `stopped` record:

- `ALERT | carry-fwd | OF4 <commit, config sha256 or package-lock>: <reason> | the attempt stops as OF4: ...`: the
  checkout, the runner config or `package-lock.json` is not the forward frozen one, or the unit's
  `CARRY_FWD_EXPECTED_COMMIT` or `CARRY_FWD_CONFIG_SHA256` does not match it.
  - **No ledger in the state folder:** nothing was written and no attempt has started (no POINT0 line exists). Restore
    the forward frozen checkout and the unit's values, then run `systemctl --user reset-failed
    carry-fwd-paper.service` (harmless after an exit 0) and `systemctl --user start carry-fwd-paper.service`. It is
    the same attempt, with the same attempt id, not a new one.
  - **A ledger exists:** the runner wrote `stopped` with cause `OF4`: only that record after the POINT0 line before
    point 0, and the OF4 `alert` and `stopped`, with no close, at or after it. The attempt is over: the next step is a
    new attempt (section 3.3). The stop is recorded before any network read, so an unreachable exchange does not
    prevent it (#381). If another refusal followed the OF4 line (`point 0`, `host` or `ledger`) and the ledger has no
    `stopped` record, the attempt is over all the same.
- `ALERT | carry-fwd | unexpected error: <name> <code>: <message> | the attempt stops as OF2 (section 3.3)`: the ledger
  refused a record (one off its allowlist, a chain that does not verify, a write after `stopped`, or a file another
  writer changed). The runner wrote the OF2 `alert` and `stopped` with no close when the ledger still took records,
  and exited 0. The attempt is over: the next step is a new attempt.

An `ALERT | carry-fwd | commit unreadable: the checkout's HEAD cannot be read (...)` or `ALERT | carry-fwd |
package-lock unreadable: package-lock.json cannot be read (...)` line ends with `not a stop: ...` and is not OF4
(ruling on #381 at a start, ruling (A) on #383 at a daily check): the file could not be read at all, which is not a
value that differs. The runner wrote nothing and exited 1, and the unit starts it again after 60 s: the start check
then exits 1 again while the file stays unreadable, and stops the attempt as OF4 if it reads but differs. Make the
checkout readable; if it repeats until the start limit, see "Recovery after start-limit-hit".

An `ALERT | carry-fwd | unexpected error: ... | the unit restarts the runner; report the error to the owner` line is
not a stop: the runner exited 1 and the unit starts it again after 60 s. A full disk or another filesystem failure of
the ledger ends this way, and the restart reopens the ledger and verifies its chain. Fix the cause and report the
error; if it repeats until the start limit, see "Recovery after start-limit-hit".

## Rollback

Before any edit of the real unit, a drop-in or the timer, keep a copy of the working file:
`cp <USER_UNIT_DIR>/carry-fwd-paper.service <USER_UNIT_DIR>/carry-fwd-paper.service.prev`. The suffix keeps systemd
from loading it. The one-line rollback of the unit is
`mv <USER_UNIT_DIR>/carry-fwd-paper.service.prev <USER_UNIT_DIR>/carry-fwd-paper.service && systemctl --user
daemon-reload && systemctl --user restart carry-fwd-paper.service`. Run the restart only when the unit was running,
and only when the ledger holds no `stopped` record and the journal shows no OF2 or OF3 stop (nor an OF4 one). A
restart counts toward the start limit.

The watcher's files have the same rollback. Keep `.prev` copies of `carry-fwd-watch.service` and of
`carry-fwd-watch.service.d/10-paths.conf` (a drop-in folder loads only names ending in `.conf`, so `10-paths.conf.prev`
is inert), and roll back with `mv` and `systemctl --user daemon-reload`. The watcher needs no restart:
the timer starts a fresh run at the next quarter past.

## A second attempt

A new attempt (section 3.3) needs a new freeze PR, a new empty state folder, a new ledger and a new kill-switch path,
and the old folder and kill-switch file stay untouched as the record of the stopped attempt. The units follow it:

1. Stop the old runner unit and disable the timer first, so that nothing runs against a folder or a checkout that is
   about to change: `systemctl --user stop carry-fwd-paper.service` (and `disable` it if it is enabled), then
   `systemctl --user disable --now carry-fwd-watch.timer`.
2. Move the dedicated plain clone to the new forward frozen commit (`git -C <CHECKOUT> fetch origin`, then
   `git -C <CHECKOUT> checkout --detach <FORWARD_FROZEN_COMMIT>`) and install from the lockfile
   (`npm ci --ignore-scripts`, run in the checkout). Check that `git -C <CHECKOUT> rev-parse HEAD` prints the new
   `<FORWARD_FROZEN_COMMIT>` and that `git -C <CHECKOUT> status --porcelain` prints nothing. The runner checks
   the commit at every start, so the unit must not start on the old checkout.
3. In a private copy of `carry-fwd-paper.service`: the new `CARRY_FWD_EXPECTED_COMMIT`, `CARRY_FWD_CONFIG_SHA256`,
   `CARRY_FWD_POINT0` and `TRADING_KILL_SWITCH_FILE`, and the new state folder in `BindPaths=` and `ReadWritePaths=`.
   The new kill-switch path lies inside the new state folder.
4. In the watcher's `carry-fwd-watch.service.d/10-paths.conf`: `CARRY_FWD_WATCH_LEDGER` set to the new ledger, and in
   `carry-fwd-watch.service` the new state folder in both `BindReadOnlyPaths=` and `ReadOnlyPaths=`. Give the new
   attempt its own `CARRY_FWD_WATCH_STATUS` file, so that the old status file stays as the record. The archive lies in
   the folder of the status file, named `journal-archive.log`: move the old attempt's archive aside first
   (`mv journal-archive.log journal-archive.<old attempt>.log`, never delete it), so that the new attempt starts
   its own.
   The new status file has no cursor, so the first run reads the last 8 days of the runner unit's journal: if the unit
   name is unchanged this includes lines of the old attempt, which carry their journal times, so read the new archive
   from the new point 0.
5. Run `systemctl --user daemon-reload` and `systemctl --user reset-failed carry-fwd-paper.service` (the old attempt's
   unit may sit failed), repeat the state-folder check of step 8 on the new config, start the runner unit, check that
   it waits for point 0, and only then run `systemctl --user enable --now carry-fwd-watch.timer`.
   Every check of section 6 is repeated for a new attempt.

## What the watcher reads and writes

- **Reads:** `systemctl --user show <unit>`, `journalctl --user -u <unit> -u <watcher unit>` (see "The journal
  archive") and the ledger, read only. It holds no key and makes no network call.
- **Configuration:** `CARRY_FWD_WATCH_UNIT`, `CARRY_FWD_WATCH_LEDGER` (the path of `ledger.jsonl`, or of its folder),
  `CARRY_FWD_WATCH_STATUS` (an absolute path) and `CARRY_FWD_WATCH_SELF_UNIT` (the watcher's own unit, `%n` in the
  drop-in). It refuses to run without all four.
- **Writes:** the status file, rewritten on every run (a temporary file in the same folder, then a rename; mode 0600),
  a small dedup record next to it, `<status file>.alerts.json`, and the journal archive, `journal-archive.log`, in the
  same folder.
- **`ALERT` lines:** `ALERT | carry-fwd-watch | <what> | <next action>` on standard error, so in the unit's journal. One
  per distinct failure per UTC day. Nothing is posted anywhere else.

Two differences from the text of section 6, both from the alerting decision recorded on issue #340. The watcher posts to
no channel, so it has no credential, no `LoadCredential=` and no network family; its status file, read once a day, is
what reports a stop. And it stands down only when the ledger holds a `stopped` record **and** the position after the
stop is 0: a stop that left a position open keeps alerting, because the evaluation must close that position.
- **The ledger path** is refused (exit code 2, one `ALERT`, no status file written) when it is neither an existing
  file nor an existing folder that holds `ledger.jsonl`. There are two exceptions, both for a ledger that does not
  exist yet: the path `ledger.jsonl` in a folder that exists, and an empty folder (the state folder before the first
  start). A mistyped name therefore never reads as "no ledger yet".
- **Unreadable ledger:** a folder not bound into the unit, a ledger over 64 MiB (code `toolarge`) or any read error but
  "no file yet" writes one `ledger-unreadable:<code>` `ALERT` per code per day. It is an alert only, not a failing-check
  id. A record with a time out of range or more than 5 minutes ahead of the clock is skipped.
- **Leftovers and durability:** a run killed halfway leaves a temporary file next to the status file, and the next run
  removes it. After each rename the watcher syncs the folder, so that a crash cannot lose the new file.
- **Exit code:** 0 after a run, whatever it found; 1 when a state file could not be written
  or the run failed (it then writes one `ALERT` line); 2 for a bad configuration. The unit is killed after 120 s.

## The journal archive

journald keeps about 7 days of the user journal and the test runs up to 26 weeks, but section 3.4 of the
pre-registration relies on the runner's `ALERT` and `STATUS` lines as the evidence for any stop. So every hourly run of
the watcher copies them out of the runner unit's journal, with the watcher's own `ALERT` lines (section 6), in one
`journalctl` call over both units with one cursor.

- **Where:** `journal-archive.log`, in the folder of the status file (`<WATCH_STATE_DIR>`), mode 0600. The watcher only
  ever appends to it: it never truncates, rewrites or rotates it. Keep that folder in the backup of the attempt, and
  keep it after the test ends, with the ledger.
- **How to read it:** it is plain text, one line per entry, oldest first: `cat <WATCH_STATE_DIR>/journal-archive.log`,
  or `grep '| ALERT |'` and `grep '| STATUS'` for one kind. Each line is `<journal time, UTC, to the millisecond> |
  <the runner's line>`, for example `2026-12-10T08:01:12.345Z | STATUS | carry-fwd | ...`. Only lines that start with
  `ALERT | carry-fwd |` (the runner's), `ALERT | carry-fwd-watch |` (the watcher's own) or `STATUS` are kept;
  everything else in the journal is left out. A line break inside a message is written as a space, and the line is cut
  at 4096 characters.
- **How it keeps its place:** the status file has a field `journal_cursor`, the journald cursor of the newest journal
  entry the watcher has read. It is written only after the append has been written and fsynced. A run that is killed
  between the two writes its lines a second time at the next run, and loses none. So **a line may appear twice, never
  zero times**: a reader who counts lines must allow for a repeated line with the same time.
- **First run:** asks for the last 8 days (`journalctl --since`). Later runs ask for `--cursor=<journal_cursor>`, which
  returns the entry the cursor names first; the watcher drops it and archives what follows.
- **A rotated cursor:** if that entry is not returned, journald has rotated it away (the watcher was down for most of a
  week, or the journal was vacuumed). The watcher writes one line `GAP | <time> | journal cursor lost, restarted from
  <time> UTC` into the archive, raises one `ALERT`, and restarts from `--since` the time inside the old cursor, so the
  archive shows exactly where a gap may lie. Lines that journald had already rotated away cannot be recovered.
- **The size cap:** 16 MiB. At the cap the watcher raises one `ALERT`, appends nothing and keeps the cursor, so no line
  is lost while the journal still holds it. Move the file aside (`mv`, never delete it) to continue: the next run
  starts a new file and archives the lines that waited.
- **`journalctl` fails** (no such program, a timeout, a bad cursor): one `ALERT` per failure code per day, the cursor is
  kept, the rest of the run is unaffected, and the next run tries again. An archive that cannot be written (a full
  disk, a symlink or a folder in its place) is one `ALERT` and exit code 1, and the cursor is not moved.
- **Daily reader:** do not rely on the watcher's own journal for this, it has the same 7 days. In the status file,
  `journal_cursor` must not be `null` once the runner has logged, and must change after new runner lines. After
  point 0's 08:20 UTC, `journal-archive.log` must exist and end with the day's `STATUS` line. Read
  `journalctl --user -u carry-fwd-watch.service` for `journal-archive` `ALERT` lines at least weekly.
- **Standing down:** after a stop with a flat position the watcher keeps archiving, so the last `STATUS` and `ALERT`
  lines of the runner are copied, and it raises no `ALERT` about the archive either.
- **Sandbox:** nothing was added to the unit. `journalctl --user` reads the user journal files of the system journal
  folder, which `ProtectSystem=strict` leaves readable, and the archive lies in the one writable folder. A transient
  unit with the unit's properties read the journal and wrote the status folder on systemd 255. The rehearsal (step 4
  and step 5 of the run order) checks this on the real host and user.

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
- `missed_points` and `last_missed_point`: how many points the runner recorded as missed (a `read-failed` alert for a
  point that has no `decision` record), and the newest of them, or `null`. The end point is not a missed point: after a
  `stopped` record with cause `end`, the point of that day and any later one are left out (the runner writes that stop
  on the end point's own day). A first miss is survived
  (a second is OF1),
  raises no `failing_checks` id and leaves only this mark, so the daily reader reads it here. A failed fill read
  (OF6) is not a missed point: its point has a decision.
- `snapshot_age_hours`: the age of the newest `snapshot` record, to 0.1 hour, or `null`.
- `stopped`: `null`, or `{"cause", "at"}` from the ledger's `stopped` record. `cause` is one of `RL1`, `RL2`, `RL4`,
  `RL5`, `OF1` to `OF6`, `end`, `owner`, `operator:RL1`, `operator:RL2`, `operator:RL4`, `operator:RL5` or
  `operator:OF1` to `operator:OF6` (section 3.4). Any other text in the ledger is written as `unrecognised`.
- `last_position_usd`: the position after the stop if there is a `stopped` record, else the newest snapshot's.
- `failing_checks`: the checks that failed on this run, from the list below.
- `stood_down`: `true` once the ledger has a `stopped` record and the last position is 0.
- `journal_cursor`: the journald cursor of the newest entry of the runner unit's journal that the watcher has archived
  or passed (see "The journal archive"), or `null` before the first entry. The watcher reads it back from here; a status
  file without it makes the next run a first run.

`inactive_reason` is one of:

- `stopped-by-runner`: the ledger has a `stopped` record, whatever the unit's fields say (exit 0, a later
  `systemctl stop`, a failed start). The ledger decides before the systemd fields. The watcher never advises starting
  the unit after a stop: the text says the next step is a new attempt (section 3.3).
- `failed`: the unit failed and was not restarted.
- `start-limit-hit`: `Result` is `start-limit-hit`, the unit hit its limit of 5 starts an hour.
- `stopped-by-operator`: the unit is inactive, exited 0 or was stopped (`systemctl stop` ends it with signal 15, which
  systemd counts as success), and the ledger has no `stopped` record. An OF2 or OF3 stop can look like this, because
  the runner cannot write a record then: the text names both and says to read the journal before any start. An OF4
  found at start can too (see "Runner exits 0 without a stopped record"): an OF4 `ALERT` line in the journal blocks a
  start in the same way.
- `not-loaded`: the unit is not installed.
- `start-condition-failed`: an `ExecStartPre=` failed, so the runner never ran and no ledger record was written
  (`Result` is `exit-code` and `ExecMainStatus` is 0, as systemd 255 reports it when the main process never started;
  another version may
  report `failed` or `unknown`, so read the `systemd` fields too). The clean-checkout check is the usual cause: restore
  the forward frozen checkout, and the unit restarts itself within 60 s (start it by hand only if it shows `failed`),
  and see "Recovery after start-limit-hit" if the limit was reached meanwhile.
- `unknown`: anything else, for example a unit that is restarting. Read the raw `systemd` fields.

`failing_checks` holds these ids:

- `unit-inactive`: the unit is not active. Checked at every run, before point 0 too.
- `no-status-today`: it is after 08:20 UTC on a day that is point 0 or later, and the ledger has no `decision` record
  for today's 08:00 point.
- `snapshot-stale`: the newest `decision` or `snapshot` record is 25 hours old or more. A point 0 with no record after
  it counts as stale 20 minutes after the point.
- `stopped-position-open`: the ledger has a `stopped` record and the position after it is not 0. Its `ALERT` replaces
  the ones for `no-status-today`, `snapshot-stale` and `unit-inactive`, which after a stop would read as a missed
  decision: no decision is due, and the evaluation closes the position (section 3.4).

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

`__tests__/forward.carry-watch.unit.test.js` fakes `systemctl`, `journalctl` and the clock, and
`__tests__/forward.carry-units.unit.test.js` parses these templates. Neither starts a unit or calls the network.
