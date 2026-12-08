# Carry shadow: the systemd unit template

`carry-shadow.service` runs `scripts/testnet/carry-shadow.js --orders` as a systemd user unit (issue #407, part of #401); the
shadow itself is described in [`docs/carry-shadow.md`](../../../docs/carry-shadow.md) and its log in
[`docs/order-log.md`](../../../docs/order-log.md). Read those first: this page covers only running it unattended.

## What this is, and is not

- The shadow is **UNJUDGED**. It tests the **order path** (placement, fills, refusals, restarts), not the strategy's
  edge. The carry paper test (#72) stays the only verdict for carry.
- The test network's funding correlates only 0.054 with the main market's, so its profit and loss say nothing about
  the strategy. Do not read them as a result.
- Live trading stays off. The key reaches `test.deribit.com` only, the live gate (`src/engine/livegate.js`) is
  unchanged, and the shadow never goes long.
- The unit places real orders on the test network every trading day, with no person watching. Treat it like any
  unattended order runner: read its journal every day.

## Files

- `carry-shadow.service`: `Restart=on-failure`, 60 s between starts, at most 5 starts an hour. It is never
  `Restart=always`: the kill switch closes the position and exits 0, and a unit that restarted on exit 0 would loop.
  Sandbox: `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=tmpfs` with the checkout bound read-only and the
  state folder bound read-write, `PrivateTmp`, `ReadWritePaths=` the state folder only, `RestrictAddressFamilies=AF_INET AF_INET6` (a host whose resolver is reached over a unix socket needs `AF_UNIX` added in the private copy),
  `SystemCallFilter=@system-service`, `SystemCallArchitectures=native`, and `UnsetEnvironment=` for every proxy, `NODE_OPTIONS` and TLS override variable
  the client refuses. It has no `CapabilityBoundingSet=`: in a user manager that line makes the start fail with
  exit status 218/CAPABILITIES.
- The key is only in the file named by `EnvironmentFile=`. The unit has no `Environment=` line.

Every `<PLACEHOLDER>` is replaced in a private copy of the file; no host name, path or account name is written in
this repository.

| Placeholder | Meaning |
|---|---|
| `<CHECKOUT>` | A dedicated **plain clone** of this repository at a reviewed commit (its `.git` is a folder, never a git worktree). It needs no `npm ci`: the shadow loads only Node built-ins and files under `src/`. |
| `<STATE_DIR>` | The folder for the order log and the kill-switch file. The only path the unit may write. Mode 0700. |
| `<ENV_FILE>` | The EnvironmentFile, mode 0600, outside the checkout and the state folder. |
| `<NODE_PATH>` | The absolute path of node (`command -v node`, as the unit's user), Node 18 or later. If it lives under the home folder, add its folder to `BindReadOnlyPaths=` in the private copy. |

## Environment variables

Every variable is read from `<ENV_FILE>`. None has a default: a missing one stops the start.

| Variable | Value |
|---|---|
| `CARRY_SHADOW_ORDER_HOST` | exactly `test.deribit.com` |
| `CARRY_SHADOW_MARKET_HOST` | exactly `www.deribit.com` (public data; never gets the key) |
| `CARRY_SHADOW_CLIENT_ID` | the test-network sub-account's API client id (scopes `account:read`, `trade:read_write`, `wallet:read`) |
| `CARRY_SHADOW_CLIENT_SECRET` | its secret. Never on a command line, in the unit or in a log |
| `CARRY_SHADOW_ACCOUNT` | the sub-account's user name; the key must belong to it |
| `CARRY_SHADOW_LOG` | absolute path of the order log, inside `<STATE_DIR>` |
| `CARRY_SHADOW_KILL_FILE` | absolute path of the kill-switch file, inside `<STATE_DIR>`; it must not exist at start |

Use the key of the dedicated carry sub-account only. Never put a main-account key here.

## Install

1. Make the dedicated clone at a reviewed commit, and check that `git status --porcelain` prints nothing.
2. Create the state folder owner-only, for example `install -d -m 0700 <STATE_DIR>`. A missing log folder stops the
   shadow with exit code 2 and a raw `ENOENT`, so create it first.
3. Write `<ENV_FILE>` with `umask 077`, so it is mode 0600. Your secret manager writes the EnvironmentFile (mode 0600)
   without printing a value: never type the key into a shell history.
4. Copy `carry-shadow.service` into the user unit folder, replace the placeholders in the copy, and run
   `systemctl --user daemon-reload`. Check the copy with `systemd-analyze --user verify` on the installed file.
5. Lingering lets the unit run with no login session: `loginctl enable-linger <user>` (usually needs root); check it with
   `loginctl show-user <user> -p Linger`, which must print `Linger=yes`.
6. Make the user journal persistent (`Storage=persistent` in `journald.conf` or a drop-in; usually needs root), or the `ALERT` and `STATUS` lines are lost at a reboot.

## Rehearsal

Run both steps before the first start, with the carry sub-account's key. The shadow talks to the exchange over HTTP
only. This is the first live check of the exchange's field names: a wrong one shows as
`API shape: <method> has no "<field>"`.

The rehearsal never places an order: the first order is sent by the real, unattended start. Be present for the first
08:00 UTC decision after the start, and read its `STATUS` line.

Probes run as transient units with `systemd-run --user --collect` and the unit's sandbox directives
(`NoNewPrivileges`, `ProtectSystem`, `ProtectHome`, the binds, `PrivateTmp`, `RestrictAddressFamilies`,
`SystemCallFilter`, `SystemCallArchitectures` and `UnsetEnvironment`). They do not run the unit's two `ExecStartPre=`
checks (plain clone, no `core.fsmonitor`, clean checkout): only a real start does, so run
`git status --porcelain` in the checkout by hand first.

```bash
# 1. the start checks: no order, no log
systemd-run --user --collect --wait --pipe \
  -p EnvironmentFile=<ENV_FILE> -p WorkingDirectory=<CHECKOUT> -p NoNewPrivileges=yes -p ProtectSystem=strict \
  -p ProtectHome=tmpfs -p BindReadOnlyPaths=<CHECKOUT> -p BindPaths=<STATE_DIR> -p ReadWritePaths=<STATE_DIR> \
  -p PrivateTmp=yes -p "RestrictAddressFamilies=AF_INET AF_INET6" -p SystemCallFilter=@system-service \
  -p SystemCallArchitectures=native \
  -p "UnsetEnvironment=HTTPS_PROXY HTTP_PROXY ALL_PROXY NO_PROXY https_proxy http_proxy all_proxy no_proxy NODE_OPTIONS NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR" \
  <NODE_PATH> scripts/testnet/carry-shadow.js --preflight
```

Every start check must print `ok`, and the last line must be `carry-shadow: preflight passed`. A `REFUSED` line names
the cause.

```bash
# 2. one dry-run decision into a scratch log: it must not be the real log
install -d -m 0700 <STATE_DIR>/rehearsal
systemd-run --user --collect --unit=carry-shadow-rehearsal \
  -p EnvironmentFile=<ENV_FILE> -p WorkingDirectory=<CHECKOUT> -p NoNewPrivileges=yes -p ProtectSystem=strict \
  -p ProtectHome=tmpfs -p BindReadOnlyPaths=<CHECKOUT> -p BindPaths=<STATE_DIR> -p ReadWritePaths=<STATE_DIR> \
  -p PrivateTmp=yes -p "RestrictAddressFamilies=AF_INET AF_INET6" -p SystemCallFilter=@system-service \
  -p SystemCallArchitectures=native \
  -p "UnsetEnvironment=HTTPS_PROXY HTTP_PROXY ALL_PROXY NO_PROXY https_proxy http_proxy all_proxy no_proxy NODE_OPTIONS NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR" \
  /usr/bin/env CARRY_SHADOW_LOG=<STATE_DIR>/rehearsal/order-log.jsonl \
  <NODE_PATH> scripts/testnet/carry-shadow.js --dry-run
journalctl --user -u carry-shadow-rehearsal.service -f
```

The dry-run waits for the next 08:00 UTC decision (up to a day). Stop it with
`systemctl --user stop carry-shadow-rehearsal.service` once it has printed one `STATUS carry-shadow ... mode=dry-run`
line, or when an `ALERT` shows the cause. Check that the `decision` line in the scratch log carries real numbers
(equity, price, position) and that no order was sent. Then move the scratch folder away. A dry-run decision in the
real log would make that day's order decide "already decided", so never point the rehearsal at it.

If the rehearsal shows an `API shape: <method> has no "<field>"` line, stop: the code is wrong, not the setup.

## Start

```bash
systemctl --user start carry-shadow.service
systemctl --user status carry-shadow.service
```

Check that the kill-switch file does not exist first: while it exists, every start flattens the account and exits 0.
Enable the unit for boot (`systemctl --user enable carry-shadow.service`) only after one decided day has been read.

## Who reads it, and when

The `ALERT` and `STATUS` lines go to the unit's journal, and nothing pages anyone. The operator is the person who
holds the test sub-account's key. The operator's daily read is the command below, and the result of each day's read is
recorded in the operator's own log.

The journal keeps only what journald's `MaxRetentionSec=` and `SystemMaxUse=` allow, so a day not read can be lost.
Check the retention on your host (`journalctl --user --disk-usage`, and `MaxRetentionSec=` in `journald.conf` or its
drop-ins), and read the journal at least once inside that window.

The daily read, run by the operator:

```bash
journalctl --user -u carry-shadow.service --since '-25h' --no-pager | grep -E 'ALERT carry-shadow|STATUS carry-shadow|\[OrderLog\] ALERT'
```

A healthy day leaves one `STATUS carry-shadow <date> mode=orders outcome=<outcome> ...` line by about 08:02 UTC. Read
`docs/carry-shadow.md` ("What a day looks like", "ALERT lines and what to do") for each outcome. Also check
`systemctl --user --failed` (it must not list the unit) and that no line is missing: no STATUS line by 08:05 UTC
means the unit is down, or restarted on a day already decided. Stderr is kept on purpose: a failed order-log write
keeps the shadow running and prints only `[OrderLog] ALERT`.

## Stop

`systemctl --user stop carry-shadow.service`. The position stays open on the test network. To leave the account flat,
use the kill switch first.

## Kill switch

Only a running or starting shadow reads the kill-switch file. A stopped unit ignores it.

1. Create the file named by `CARRY_SHADOW_KILL_FILE`. A running shadow sees it within 60 s, closes the position with
   one reduce-only market order, records the flat position, and **exits 0**. With `Restart=on-failure` the unit then
   stays stopped.
2. If the unit is stopped, start it with the file in place: a start flattens and exits 0. If it is `failed`, run
   `systemctl --user reset-failed carry-shadow.service` first.
3. Read the journal for `the kill switch closed the position; exiting`. A `did not close` ALERT is exit 1: the unit
   restarts and tries the close again, up to 5 starts an hour. Close the position on the test site by hand, then run
   the kill switch again so the flat position is recorded.
4. Delete the file before the next start. A reboot with the file still in place flattens and exits 0 again: safe, but
   the unit stays stopped.

## Recovery

- **After a crash or kill: compare the exchange position with the last `position` line of the order log by hand.** A
  fill of 10 USD or less stays inside the drift tolerance, so no ALERT shows and the log is stale. If they differ,
  reset with the kill switch.
- **The unit is `failed`** (start limit hit): the journal says why. Fix the cause, then
  `systemctl --user reset-failed carry-shadow.service` and start it. A start at boot can race the network and use up
  the limit; the same two commands recover it.
- **Killed after the decision, before the order:** a restart on the same day places no order. The next day trades.

## Leaked key

If the key may have leaked, in this order. Flatten first: once the key is revoked, the shadow cannot close anything.

1. Create the file named by `CARRY_SHADOW_KILL_FILE`.
2. If the unit is `failed`, run `systemctl --user reset-failed carry-shadow.service`. If it is stopped, start it. A
   running or starting shadow reads the file.
3. Wait for the journal line `the kill switch closed the position; exiting`. If a `did not close` ALERT shows,
   close the position on the test site by hand.
4. Stop the unit if it is still running, and delete the kill-switch file.
5. The operator revokes and recreates the key on the test site (Deribit's test network) and in whatever secret store
   holds it.
6. Your secret manager writes the new EnvironmentFile (mode 0600) without printing a value: run `umask 077` first,
   then redirect from the store's read command into `<ENV_FILE>`, and check `stat -c %a <ENV_FILE>` prints 600.
7. Run `--preflight` again, then start the unit.

## Order log

The log at `CARRY_SHADOW_LOG` only grows: there is no rotation or size cap. Rotate it only while the unit is stopped,
and only when the account is flat (kill switch first): the shadow reconciles against it and decides once a day from
it, so a missing log reads as a flat account and a day already decided would be decided again. To archive it, copy it.
A reader of the log skips a partial last line: a kill mid-write can leave one, and the next start ends it.
`readOrderLog` in `src/orderlog.js` does this.

## Rollback

1. Kill switch (above), then stop the unit.
2. To keep deciding without orders, run `--dry-run` against a new log (see "Rehearsal"), not the real one.
3. To remove it: `systemctl --user disable carry-shadow.service`, delete the installed copy, run
   `systemctl --user daemon-reload`, and revert the change that added the order mode (#406). Nothing else in the
   repository reads `CARRY_SHADOW_*` or the carry log. Delete the key at the operator's discretion, in your secret manager and on
   the test site.
