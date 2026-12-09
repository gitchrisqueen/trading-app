# The test dashboard site

A static page that shows where each running test stands (issue #530): the carry paper test, the carry testnet account
and the futures test (T28). The site is `index.html`, `glossary.html`, `app.css`, `app.js`, `icons.svg` and the fonts
in this folder. GitHub Pages serves it once the owner turns Pages on; until then it is not published.

## Who reads it

The owner, to follow the tests through the whole testing period, and anyone who finds the repository: the page is
public. It is a status page, not a result. Nothing on it is judged: the carry paper test is judged once, at the end,
by its evaluation, and the futures test uses licensed market data, so its numbers stay private; when it ends, the page
shows only the verdict: passed or failed.

## The data contract

The page reads one file, `data/dashboard.json`, by relative path. Its schema is `trading-app-dashboard/1`, defined in
#530 and checked by `src/dashboard/schema.js`; `docs/dashboard.md` says what each field holds and how the exporter
(`scripts/dashboard/export.js`) builds it. All times are ISO-8601 UTC. A field may be added; renaming or removing one
needs a new `schema` value.

`data/dashboard.sample.json` is committed synthetic data. The page reads it, and shows a SAMPLE banner, when
`data/dashboard.json` is missing or cannot be read.

## The overlay

The live `dashboard.json` is never committed to `master`. It lives alone on the `dashboard-data` branch:

1. `scripts/dashboard/publish.sh`, in three stages started by `scripts/dashboard/systemd/dashboard-publish.timer` at
   08:35 and 20:35 UTC ("Publishing unattended" below), exports the file, commits it as the only file of a new commit
   with no parent, and force-pushes that commit to `dashboard-data` with `--force-with-lease`. The branch therefore
   holds one commit and no history of old data.
2. It then starts `.github/workflows/pages.yml` with `workflow_dispatch` on `master`. GitHub reads a workflow for a
   push event from the pushed commit, and the data branch holds no workflow, so a push alone starts nothing.
3. The workflow checks out `master`, copies `dashboard.json` from `dashboard-data` into `site/data/`, runs the leak
   check, and deploys `site/`.

### Before the first publish: a 404 and the SAMPLE

Until `dashboard-data` exists, the workflow deploys the site without `data/dashboard.json`. Every page load then logs
one 404 for `data/dashboard.json` in the browser console and shows the sample with its SAMPLE banner. That is
expected. From the first publish on, the live file exists on every deploy.

## The leak check

`dashboard.json` is public, so it must hold no host name other than `github.com`, `gitchrisqueen.github.io`,
`test.deribit.com` and `www.deribit.com`, no e-mail address, no absolute local path, no key-like word or long hex or
base64 run, no exchange account user name and no internal system name. `src/dashboard/leak.js` is the rule
(`docs/dashboard.md`, "The leak rule"). It runs twice:

- **At export.** `export.js` refuses to write the file on any hit, and `publish.sh` then prints an `ALERT` line and
  pushes nothing. Here the rule includes the **private denylist**, the only way to catch account user names, the host's
  own name and the internal system name, which cannot be told from ordinary words.
- **In the Pages workflow.** The schema check and the public part of the rule run again on the file about to be
  deployed, and on the sample. The workflow has no denylist: it is private and never reaches GitHub.

The denylist is a text file kept outside the repository, passed with `--denylist`. Each line is the sha256, in
lowercase hex, of one lowercased term of 3 to 64 characters; lines starting with `#` and blank lines are skipped. It
is the format of a `denylist.sha256` file:

```bash
printf '%s' '<term>' | tr '[:upper:]' '[:lower:]' | sha256sum | cut -d' ' -f1 >> <denylist file>
```

The export refuses to run without it, or with a file that has no term. Its terms are never written in this
repository, in an issue or in a log.

## Publishing unattended

`scripts/dashboard/publish.sh --stage fetch|export|push [--dry-run]` and the unit templates in
`scripts/dashboard/systemd/`. The script's header lists each stage's steps and settings. The publisher is split into
three stages, one unit each, so that no JavaScript from the repository ever runs where the push credential is:

| Stage | Unit | Credential | Network | Runs | Writes |
|---|---|---|---|---|---|
| fetch | `dashboard-publish-fetch.service` | yes | IPv4 and IPv6 only | git, gh | the checkout, `in/`, empties `out/` |
| export | `dashboard-publish-export.service` | no | none | node `scripts/dashboard/export.js` | `out/` only |
| push | `dashboard-publish-push.service` | yes | IPv4 and IPv6 only | git, gh | the checkout's `.git` |

- The stages share a state folder, `DASHBOARD_STATE_DIR`, with `in/` (the commit fetched and the #418 body) and
  `out/` (`dashboard.json`). The timer starts the fetch stage; each stage starts the next only on success
  (`OnSuccess=`), so a failed stage stops the run and stays failed.
- Fetch and push hold the credential, and run no node. They have no `AF_UNIX` socket, so nothing in them can reach
  the user or system bus (and through it start a unit outside the sandbox) or any other local socket.
- Export has no credential, no gh and no network. Where its sandbox is in force ("Check that the sandbox is in
  force" below), the checkout and `in/` are read only to it, so it cannot change `publish.sh`, `.git/config`, hooks,
  refs or objects that the push stage uses next, and `out/` is the only folder it writes. Its own process can still
  see other processes of the same user: in a user manager it is not isolated from the owner's other files and
  processes, and it refuses to run there, unless the owner sets the acknowledged-risk switch ("The acknowledged-risk
  switch" below).
- The push stage pushes only `out/dashboard.json` written after this run's fetch (at most an hour ago), and only a
  regular file (never a symlink, nor one in a symlinked `out/`), as the only file of a new commit with no parent,
  to `dashboard-data` only, with `--force-with-lease`. It fetches the branch back and checks with git that it holds
  exactly the pushed file, then starts `pages.yml` on `master`.
- The push stage then waits for that Pages run. It finds the run by id: the newest `pages.yml` dispatch run on
  `master` is listed just before the dispatch, and the run waited for is the first one listed with a higher id, so an
  older run is never taken for it. It reads the run's status every 15 seconds, at most 40 times (10 minutes). A run
  that fails, is cancelled or does not finish gets one fresh dispatch, never a rerun: a deploy can fail once just after
  its upload, and a rerun of that run then finds two artifacts and fails too. When the second run also fails, the
  stage prints `ALERT dashboard | the Pages deploy failed twice (runs <id1>, <id2>), ...` and exits non-zero; the data
  branch is pushed, but the site may still show the older data. It never dispatches a third run.
- Every stage runs git with no system or global git configuration, no hook, no fsmonitor program and no redirect, and
  refuses a checkout whose `.git/config` holds any key beyond what a plain clone writes (`core` format keys,
  `remote.origin.url`, `remote.origin.fetch`, `branch.<name>.remote` and `.merge`): a filter, include, URL rewrite,
  credential, proxy or push URL there stops the run.
- Fetch and push refuse a checkout with a modified or untracked file. The run uses only `DASHBOARD_REVIEWED_COMMIT`, a
  commit already on `origin/master`: the fetch stage fetches and checks that commit out, and never pulls.
- The state of the tests is read only. The export unit binds those folders read-only, so the publisher cannot change a
  running test.
- Any failure prints one line, `ALERT dashboard | <what> | <next action>`, and exits non-zero. This covers a refused
  export, a dirty checkout, a failed push, and stale data. The export writes no `out/dashboard.json` when it refuses,
  so the push stage then has nothing to push.
- Stale data means a stale source. While the carry paper test is shown as running, the carry watcher's `checked_at`
  must be present and at most 3 hours old (it runs hourly), and the ledger must hold a record at most 26 hours old
  (it writes one every day). A test that is waiting, ended or stopped leaves its sources idle, so they do not block.
  The `generated_at` limit of 13 hours is only a clock check: `generated_at` is the export's own time.
- No stage starts in the 07:50 to 08:15 UTC window in which the carry tests decide. The timer never starts a run there,
  and each stage reads the clock with `date -u` and refuses inside the window (or when the clock cannot be read). The
  three stages run for at most 40 minutes in all (5 each for fetch and export, 30 for push, which holds the two
  Pages waits). `Persistent=false`, so a run missed while the host was down is not made up at boot.
- `--dry-run` runs every stage without the credential: no origin check, no push, no workflow start and no wait. The
  push stage then leaves the commit on a local `dashboard-data` branch to inspect. Always try a change with
  `--dry-run` first.

### Install

Preconditions: `.github/workflows/pages.yml` is on `master`, Pages is on, and `master` is protected (see below). Until
the workflow is there, its start fails and every run ends with an `ALERT` line.

The `github-pages` environment must allow deployments from `master` only, never from `dashboard-data`. The publish
script starts the workflow on `master`, and the data branch holds only `dashboard.json`, so nothing needs that branch
to deploy. Check it in Settings, Environments, `github-pages`, Deployment branches and tags: one rule, `master`.

Before you enable the timer, check that the protection of `master` also binds an administrator, because the
credential may be the owner's own login:

```bash
gh api repos/gitchrisqueen/trading-app/rulesets --jq '.[] | {id, name, enforcement}'
gh api repos/gitchrisqueen/trading-app/rulesets/<ID> \
    --jq '{enforcement, bypass_actors, conditions, rules: [.rules[].type]}'
gh api repos/gitchrisqueen/trading-app/branches/master/protection --jq '.enforce_admins.enabled'
```

The ruleset that covers `master` (its `conditions` include `~DEFAULT_BRANCH` or `refs/heads/master`) must be
`active` with an empty `bypass_actors` list and the `non_fast_forward` and `deletion` rules. The last command answers
`Branch not protected (HTTP 404)` when there is no classic branch rule, which is fine when the ruleset holds; a
classic rule, if there is one, must show `true`. If an administrator may bypass it, the credential can rewrite
`master`: fix that in Settings, Rules first.

1. Clone the repository afresh, as a plain clone with the default fetch settings (not a worktree, not
   `--single-branch`): `git clone https://github.com/gitchrisqueen/trading-app.git <CHECKOUT>`.
2. Create the state folder outside the clone, mode 0700, with an `out/` folder in it: `install -d -m 700
   <STATE_DIR> <STATE_DIR>/out`.
3. Create the EnvironmentFile outside the clone with mode 0600 (`install -m 600 /dev/null <ENV_FILE>`) and write
   these seven variables, one `NAME=value` per line: `DASHBOARD_REVIEWED_COMMIT`, `DASHBOARD_STATE_DIR`,
   `DASHBOARD_PAPER_LEDGER`, `DASHBOARD_WATCH_STATUS`, `DASHBOARD_TESTNET_LOG`, `DASHBOARD_DENYLIST` and
   `DASHBOARD_NODE` (the absolute path of node). It holds no credential: all three stages read it. `GH_TOKEN`,
   `DASHBOARD_NOW` and `DASHBOARD_TEST_ORIGIN` never go in it.
4. Choose the token source (next section).
5. Dry run, as the unit's user and outside the decision window, one stage after another:

   ```bash
   (set -a; . <ENV_FILE>; set +a
    for s in fetch export push; do bash <CHECKOUT>/scripts/dashboard/publish.sh --stage "$s" --dry-run || break; done)
   ```

   It must print no `ALERT` line and end with `dashboard: dry run, dashboard-data built locally at <commit> ...`.
6. Copy the three service templates and the timer into `~/.config/systemd/user/`, replace every `<PLACEHOLDER>` in
   the copies as the table below says, then `systemctl --user daemon-reload` and `systemd-analyze --user verify` on
   each copy. No `<` may be left outside a comment line: `grep -n '^[^#]*<' <copies>` prints nothing.
7. Run both probes in "Check that the sandbox is in force" below. Go on only when they show what that section
   expects. Otherwise follow its remedy; if the remedy is not possible, stop here and leave the timer disabled.
   Probe 2 always fails in a user manager, because every process there runs as the same user. So the user-unit
   copies serve only the dry run and the probes: a real run of their export stage always refuses, unless the owner
   sets the acknowledged-risk switch ("The acknowledged-risk switch" below). Steps 8 to 10 are the user-manager form;
   on a host that takes the remedy, follow "System-unit install" below instead.
8. A user timer runs only while the user's manager runs: if the user is not always logged in, enable lingering
   (`loginctl enable-linger <user>`).
9. Run once by hand, outside the decision window: `systemctl --user start dashboard-publish-fetch.service`, then read
   the three journals (Operate, below). Go on only when the push stage's last line is `dashboard: published ...`.
10. `systemctl --user enable --now dashboard-publish.timer`.

#### Placeholders

| Placeholder | What to put there | Units |
|---|---|---|
| `<CHECKOUT>` | the dedicated clone (step 1) | all three |
| `<STATE_DIR>` | the state folder (step 2) | all three |
| `<ENV_FILE>` | the EnvironmentFile (step 3) | all three |
| `<FAILURE_UNIT>` | a unit the host starts when a stage fails, for example one that runs the host's own alert command; if the host has none, delete the `OnFailure=` line and rely on the staleness check (Operate) | all three |
| `<TOKEN_SOURCE>` | one line, `BindReadOnlyPaths=<GH_HOSTS>` or `EnvironmentFile=<TOKEN_FILE>` (The credential, below) | fetch, push |
| `<GH_HOSTS>` | the gh login's `hosts.yml`; with the token-file source, `/dev/null` (the wrapper reads a token from it only when it is a regular file) | fetch, push |
| `<TOKEN_FILE>` | the owner's token file, only with the token-file source | fetch, push |
| `<GH_PATH>` | the absolute path of gh (`command -v gh`) | fetch, push |
| `<GH_PREFIX>` | the folder that holds gh and its libraries, bound read-only; when gh is under `/usr`, put `/usr` | fetch, push |
| `<PAPER_STATE_DIR>` | the carry paper test's state folder (the ledger) | export |
| `<WATCH_STATE_DIR>` | the folder of the carry watcher's status file | export |
| `<SHADOW_STATE_DIR>` | the carry testnet account's state folder (the order log) | export |
| `<DENY_DIR>` | the folder of the private denylist file | export |
| `<NODE_PREFIX>` | the folder that holds `DASHBOARD_NODE`, bound read-only; when node is under `/usr`, put `/usr` | export |
| `<EXPORT_ENV_FILE>` | only with the acknowledged-risk switch: the export's own EnvironmentFile (The acknowledged-risk switch, below); otherwise leave its line commented | export |

The chain needs `OnSuccess=` and `OnFailure=` (systemd 249 or newer); `systemd-analyze --user verify` in step 6 shows
an older manager.

### The credential

The token is never in the EnvironmentFile and never in the repository. Each token stage's template has one line,
`<TOKEN_SOURCE>`, for the owner to fill with one of two choices:

- **The gh login, read at run time:** `BindReadOnlyPaths=<GH_HOSTS>`, the gh login's `hosts.yml`. The unit's
  `ExecStart` reads the token with `gh auth token` at each run and hands it to `publish.sh` in `GH_TOKEN`. Nothing is
  written. This token reaches whatever that login reaches.
- **A token file the owner writes:** `EnvironmentFile=<TOKEN_FILE>`, a file outside the clone, mode 0600, with the one
  line `GH_TOKEN=<token>`. A fine-grained token limited to this repository is the narrowest: Contents read and write
  (to push `dashboard-data`), Actions read and write (to start the Pages workflow) and Issues read (for the #418
  body). The owner creates it, gives it an expiry date and rotates it before that date (new token, replace the line,
  repeat the dry run, revoke the old token).

Either way the script gives the token to git only through a credential helper's environment, for the one push, never
on a command line; every other git call runs with it removed from the environment. The export unit has no token
source at all, and its stage refuses to run when a token is set. Contents write reaches every branch, `master`
included, which is why `master` must stay protected against this credential.

### Check that the sandbox is in force

What a user manager enforces:

- **Always:** the seccomp settings, `RestrictAddressFamilies=` and `SystemCallFilter=`, and `NoNewPrivileges=`. So the
  token stages can never open an `AF_UNIX` socket (no bus, no other local socket), and the export can open no socket
  at all.
- **Only with user namespaces:** the mount settings, `ProtectHome=`, `ProtectSystem=`, the binds,
  `InaccessiblePaths=` and `PrivateNetwork=`. A user manager that cannot create user namespaces skips them without
  failing the unit (it logs `... proceeding without` for `PrivateNetwork=`).
- **Never:** `ProtectProc=` and `ProcSubset=` are not supported in a user manager (systemd.exec). Even under a system
  manager, `ProtectProc=invisible` hides only other users' processes. The templates carry both for a system manager.

So in a user manager the export runs as the owner, and it can see the owner's other processes, and through
`/proc/<pid>/environ` their environments. It is then isolated from the checkout, the bus and the network only, not
from the owner's other files and processes. The export stage checks this itself. A real run refuses with
`ALERT dashboard | the export can write the checkout or in/, or reach its user's other files and processes,
nothing run | it is isolated from the bus and network only: ...` when the checkout or `in/` is writable, the home
`.config` is visible, or it can read the environment or the root of any other process (`/proc/<pid>/environ` or
`/proc/<pid>/root`). The whole run then stops before the push.

Before you enable the timer, run both probes (each with `--collect`, so a failed probe does not stay in the failed
list):

1. **The token stages' settings.** Expected: `no-unix-socket`. On a host where the mount settings hold, also
   `home-hidden` and `no-bus`.

   ```bash
   systemd-run --user --collect --wait --pipe -p ProtectHome=tmpfs -p 'RestrictAddressFamilies=AF_INET AF_INET6' \
       -p "InaccessiblePaths=-$XDG_RUNTIME_DIR/bus" /bin/sh -c '[ -e "$HOME/.config" ] && echo home-visible ||
       echo home-hidden; [ -e "$XDG_RUNTIME_DIR/bus" ] && echo bus-visible || echo no-bus;
       python3 -c "import socket; socket.socket(socket.AF_UNIX)" 2>/dev/null && echo unix-socket || echo no-unix-socket'
   ```

2. **The export's settings, run the way the export unit will run** (in the manager and as the account it will use).
   It checks every other process, PID 1, and the owner's gh login through one of the owner's processes, whose PID you
   pass in. `MANAGERPID` is not used: a system manager does not set it. Replace `<owner>` with the owner's user name.

   ```bash
   owner_pid="$(pgrep -u <owner> -o)" && [ -n "$owner_pid" ] ||
       { echo 'probe failed: no process of <owner>'; false; } &&
   systemd-run --user --collect --wait --pipe -p ProtectHome=tmpfs -p ProtectProc=invisible -p ProcSubset=pid \
       -p PrivateNetwork=yes -p NoNewPrivileges=yes /bin/sh -c 'n=0; r=0
       for p in /proc/[0-9]*; do [ "${p#/proc/}" = "$$" ] && continue; n=$((n + 1))
           { [ -r "$p/environ" ] || [ -r "$p/root" ]; } && r=$((r + 1)); done
       echo "other processes: $n"
       [ "$r" -eq 0 ] && echo other-process-environ-hidden || echo other-process-environ-readable
       [ -r /proc/1/environ ] && echo pid1-environ-readable || echo pid1-environ-hidden
       [ -r "/proc/$1/root$2/.config/gh/hosts.yml" ] && echo gh-login-readable || echo gh-login-hidden' \
       probe "$owner_pid" "$(getent passwd <owner> | cut -d: -f6)"
   ```

   Expected: `other processes: 0` (only the probe's own shell, which is not counted),
   `other-process-environ-hidden`, `pid1-environ-hidden` and `gh-login-hidden`. Any `readable`, or any other process
   counted, means the export can reach another process: do not enable the timer. In a user manager it always prints
   `other-process-environ-readable`, because the manager and the owner's other processes run as the same user. On one
   host checked on 2026-12-08 it printed 345 other processes, `other-process-environ-readable`, `pid1-environ-hidden`
   and `gh-login-hidden`.

**Remedy when probe 2 is not as expected.** In order:

1. Find out why the mount settings are skipped. On Ubuntu 24.04,
   `cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns` prints `1` when AppArmor stops unprivileged user
   namespaces, which includes the user manager's. Changing that is a host-wide security decision for the machine's
   owner, and it does not fix the same-user `/proc` reach.
2. Run the publisher under the system manager instead, with the export under an account of its own (System-unit
   install, below; it needs root). There `ProtectProc=invisible` hides the owner's processes from the export.
3. If neither is possible, stop: leave the timer disabled and run no real stage. The dry run (Install, step 5) stays
   available to check the data. The one exception is the switch below, when the owner accepts the risk.

#### The acknowledged-risk switch

Ruling 297 accepts the risk on one host, for now: the three stages run as user units, and the export runs although
its isolation is not in force. The owner turns that on with a switch that only the export unit reads:

1. Create the export's own EnvironmentFile outside the clone, mode 0600 (`install -m 600 /dev/null
   <EXPORT_ENV_FILE>`), holding the one line `DASHBOARD_EXPORT_ISOLATION=not-in-force-accepted-ruling-297`.
2. In the export unit's copy, uncomment `#EnvironmentFile=<EXPORT_ENV_FILE>` and put that file's path there. Then
   `systemctl --user daemon-reload`.

Never put the switch in `<ENV_FILE>`, in the fetch or push unit, or in the manager's environment: the fetch and push
stages hold the credential, and refuse the switch with `ALERT dashboard | DASHBOARD_EXPORT_ISOLATION is set in the
<stage> stage, nothing run | ...` and exit 2, so the run stops before anything is fetched or pushed. Any value other
than the exact one above is refused in the export stage the same way.

What the switch means: a real export skips only the refusal described above (a writable checkout, `.git` or `in/`, a
visible home `.config`, or another process within reach). The export, which runs the repository's JavaScript, can then
read and write its user's files, including the checkout and `in/` that the push stage runs next, and the token's
source on disk (the gh login or the token file), and it can see its user's other processes. What it does not change:
the token is never in the export's environment. The export unit has no token source and unsets `GH_TOKEN` and
`GITHUB_TOKEN`, and the export refuses to start, switch or not, when `GH_TOKEN`, `GITHUB_TOKEN` or any exported
variable whose name holds `TOKEN` (in any case) is set and not empty. Every other check of the three stages runs as
before.

With the switch set, every export run prints this one line before the exporter starts:

```text
WARN dashboard | export isolation is not in force (ruling 297): it runs with its user's files and processes visible
```

It starts with `WARN`, not `ALERT`, because the run goes on: an `ALERT` line means a failed run that published
nothing, and a host that alerts on `ALERT` lines would then report every good run as failed. Find it with
`journalctl --user -u dashboard-publish-export.service -o cat | grep '^WARN dashboard'`.

The acceptance lasts until the host fix after the carry tests end (the remedy above). Then comment the line again,
`trash` the export's EnvironmentFile, run `systemctl --user daemon-reload`, and run both probes again.

#### System-unit install

The token stages run as the owner, the export as a dedicated account. They share one group, so the export can read
what fetch writes and the push stage can read what the export writes. Below, `<owner>` is the owner's account,
`dashexport` the export's account and `dashpub` the shared group; pick your own names.

1. Remove the user-unit copies first, so two schedulers never run:
   `systemctl --user disable --now dashboard-publish.timer`, then `trash` (or move away) the four copies in
   `~/.config/systemd/user/` and run `systemctl --user daemon-reload`.
2. Create the group and the account, and put the owner in the group: `groupadd dashpub`,
   `useradd --system --no-create-home --shell /usr/sbin/nologin --gid dashpub dashexport`,
   `usermod -aG dashpub <owner>`.
3. Ownership and modes:

   | Path | Owner:group | Mode | Why |
   |---|---|---|---|
   | `<STATE_DIR>` | `<owner>:dashpub` | 0750 (not the 0700 of Install, step 2) | the export may enter it, not write it |
   | `<STATE_DIR>/in` | `<owner>:dashpub` | 0750 | fetch writes it; the export reads it |
   | `<STATE_DIR>/out` | `<owner>:dashpub` | 2770 | the export writes it; the push stage reads it; fetch empties it (it owns the folder) |
   | `<CHECKOUT>` | `<owner>:dashpub`, recursively | group read, no group write (`chmod -R g+rX,g-w`) | the export reads `scripts/dashboard/export.js`; nothing else writes it |
   | `<PAPER_STATE_DIR>`, `<WATCH_STATE_DIR>`, `<SHADOW_STATE_DIR>`, `<DENY_DIR>` | unchanged | read access for `dashpub` only, by ACL: `setfacl -R -m g:dashpub:rX <dir>` and the default ACL `setfacl -R -d -m g:dashpub:rX <dir>`, so files the tests write later stay readable | the export reads them; the running tests keep their own owner and modes |

   The folders, created or reset to that layout:
   `install -d -o <owner> -g dashpub -m 0750 <STATE_DIR> <STATE_DIR>/in` and
   `install -d -o <owner> -g dashpub -m 2770 <STATE_DIR>/out`.

   The export stage reads the checkout's `.git/HEAD` as a file and runs no git, so git's refusal of a repository that
   another account owns does not stop it.

4. Copy the three services and the timer into `/etc/systemd/system/`, fill the placeholders as in the table above,
   and add to each `[Service]`: `Group=dashpub` and `UMask=0027` (in place of `UMask=0077`, so each file a stage writes
   is readable by the group); to the fetch and push stages `User=<owner>`; to the export stage `User=dashexport`.
   In the token stages, replace `-%t/bus` with `-/run/user/<owner uid>/bus`.
5. `systemctl daemon-reload`, then `systemd-analyze verify /etc/systemd/system/dashboard-publish-*.service
   /etc/systemd/system/dashboard-publish.timer`.
6. Run probe 2 under the system manager as the export's account: the same command without `--user` and with
   `-p User=dashexport -p Group=dashpub`, as root. Expect the output given there.
7. No lingering is needed: the system manager always runs.
8. Run once by hand, outside the decision window: `systemctl start dashboard-publish-fetch.service`. Then check:
   the export stage's journal ends with `dashboard: exported out/dashboard.json, <N> s old`, with no
   `dubious ownership` and no `not at DASHBOARD_REVIEWED_COMMIT` line; `stat -c '%U:%G %a'
   <STATE_DIR>/out/dashboard.json` shows `dashexport:dashpub 640` (another mode means the export copy lacks
   `UMask=0027`: fix it and run again); and the push stage's last line is `dashboard: published ...`.
9. `systemctl enable --now dashboard-publish.timer`.
10. Operate (below) works the same with `systemctl` and `journalctl` without `--user`: `systemctl --failed`,
    `journalctl -u dashboard-publish-fetch.service -u dashboard-publish-export.service -u
    dashboard-publish-push.service --since today`, `systemctl list-timers dashboard-publish.timer`.

The token stages need name resolution without `AF_UNIX`. A host whose `/etc/nsswitch.conf` resolves names through
`resolve` (systemd-resolved's socket) fails the fetch with a `git fetch failed` ALERT; use `dns` there.

### Operate

- **Start a run by hand** (outside 07:50 to 08:15 UTC): `systemctl --user start dashboard-publish-fetch.service`. The
  other two stages follow on success. Start one stage alone only to repeat it after a fix: the push stage refuses an
  export older than this run's fetch.
- **Stop:** `systemctl --user stop dashboard-publish-fetch.service dashboard-publish-export.service
  dashboard-publish-push.service`, and `systemctl --user disable --now dashboard-publish.timer` to stop scheduling.
- **Next run:** `systemctl --user list-timers dashboard-publish.timer`.
- **Read a run:** `journalctl --user -u dashboard-publish-fetch.service -u dashboard-publish-export.service -u
  dashboard-publish-push.service --since today`. A healthy run's last three lines are `dashboard: fetched, the
  checkout is at <commit>`, `dashboard: exported out/dashboard.json, <N> s old` and `dashboard: published
  dashboard.json (blob <hash>) on dashboard-data at <commit>`.
- **Who sees a failure:** a failed stage stays failed, shows in `systemctl --user --failed`, and starts
  `<FAILURE_UNIT>` (`OnFailure=`), the host's own alert. Its `ALERT` line is in that unit's journal. Nothing in this
  repository sends the alert further. `systemctl --user reset-failed <unit>` clears a failure once it is understood.
- **A run that never happened** (the timer did not fire: lingering off, the manager down, the host off) leaves no
  failed unit. Check from the host's monitoring, not from the timer, that the newest data is at most 26 hours old (two
  missed runs and two hours). The repository is public, so this reads public data only:

  ```bash
  last="$(gh api repos/gitchrisqueen/trading-app/commits/dashboard-data --jq .commit.committer.date)" &&
      [ $(( $(date -u +%s) - $(date -u -d "$last" +%s) )) -le $((26 * 3600)) ] ||
      echo 'ALERT dashboard | dashboard-data is older than 26 hours, or unreadable | read the three journals'
  ```
- **A new reviewed commit:** only `DASHBOARD_REVIEWED_COMMIT` runs. After a change to the dashboard code merges, the
  operator sets it to the merge commit in the EnvironmentFile and repeats the dry run (Install, step 5); the next timer
  run then uses it. Until then the publisher keeps running the older commit.

### If the credential may have leaked

In this order:

1. `systemctl --user disable --now dashboard-publish.timer`, and stop the three stages (above).
2. Revoke it. The gh login: `gh auth logout`, then revoke the gh CLI's OAuth app in GitHub (Settings, Applications,
   Authorized OAuth Apps). A token file: delete the token in GitHub (Settings, Developer settings), then the file.
3. Audit what it pushed: the repository's activity view (Insights, or `https://github.com/gitchrisqueen/trading-app/
   activity`), the branches page, the Actions runs, and the security log of the account (Settings, Security log) for
   every repository that login reaches.
4. Create a new credential only after the cause is found, and repeat the install's dry run.

## Rolling back a bad publish

- **Bad data, not a leak:** run the publisher again once the cause is fixed; the new commit replaces the old one.
  To show a checked `dashboard.json` instead (`<FILE>`), stop the timer first (or the next run replaces it), then run
  this in the clone, outside the decision window, with `GH_TOKEN` set from the token source you chose: for the gh
  login, `GH_TOKEN="$(gh auth token)"`; for a token file, `(set -a; . <TOKEN_FILE>; set +a; ...)`.

  ```bash
  git -c core.hooksPath=/dev/null fetch --prune origin
  blob="$(git hash-object -w --no-filters -- <FILE>)"
  tree="$(printf '100644 blob %s\tdashboard.json\n' "$blob" | git mktree)"
  data="$(git -c user.name=dashboard-publish -c user.email=dashboard-publish@users.noreply.github.com \
      commit-tree "$tree" -m 'dashboard data, rolled back')"
  git -c core.hooksPath=/dev/null -c credential.helper= \
      -c 'credential.helper=!f() { echo username=x-access-token; echo "password=${GH_TOKEN}"; }; f' \
      push --force-with-lease="refs/heads/dashboard-data:$(git rev-parse --quiet --verify origin/dashboard-data)" \
      origin "$data:refs/heads/dashboard-data"
  gh workflow run pages.yml -R gitchrisqueen/trading-app --ref master
  ```

- **A leak:** the `dashboard-data` branch is public as soon as it is pushed, whether Pages is on or not. In order:
  turn Pages off (Settings, Pages); stop the timer; delete the branch (`git push origin --delete dashboard-data` with
  the credential helper above, or from the repository's Branches page); change or rotate whatever the file exposed (a
  credential, an account name). A force-push or a branch delete does not purge the old commit: it stays reachable by
  its id (and in forks and caches) until GitHub Support purges it, or the repository is deleted and created again.
  Ask GitHub Support for the purge, and treat anything published as public. Then fix the cause, add the term to the
  denylist, and publish again.
- **Stop publishing:** stop and disable `dashboard-publish.timer`. Deleting `dashboard-data` and re-running the
  workflow puts the page back on the SAMPLE.
