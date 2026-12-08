# The test dashboard site

A static page that shows where each running test stands (issue #530): the carry paper test, the carry testnet account
and the futures test (T28). The site is `index.html`, `glossary.html`, `app.css`, `app.js`, `icons.svg` and the fonts
in this folder. GitHub Pages serves it once the owner turns Pages on; until then it is not published.

## Who reads it

The owner, to follow the tests through the whole testing period, and anyone who finds the repository: the page is
public. It is a status page, not a result. Nothing on it is judged: the carry paper test is judged once, at the end,
by its evaluation, and the futures test shows no result before its results pull request merges.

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
- Export has no credential, no gh, no gh login file and no network. The checkout and `in/` are read only to it, so it
  cannot change `publish.sh`, `.git/config`, hooks, refs or objects that the push stage uses next. `out/` is the only
  folder it writes.
- The push stage pushes only `out/dashboard.json` written after this run's fetch (at most an hour ago), as the only file
  of a new commit with no parent, to `dashboard-data` only, with `--force-with-lease`. It fetches the branch back and
  checks with git that it holds exactly the pushed file, then starts `pages.yml` on `master`.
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
  three stages run for at most 15 minutes in all. `Persistent=false`, so a run missed while the host was down is not
  made up at boot.
- `--dry-run` runs every stage without the credential: no origin check, no push and no workflow start. The push stage
  then leaves the commit on a local `dashboard-data` branch to inspect. Always try a change with `--dry-run` first.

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
3. Create the EnvironmentFile outside the clone with mode 0600 (`install -m 600 /dev/null <ENV_FILE>`) and write the
   variables the script's header lists, one `NAME=value` per line. It holds no credential: all three stages read it.
4. Choose the token source (next section).
5. Dry run, as the unit's user and outside the decision window, one stage after another:

   ```bash
   (set -a; . <ENV_FILE>; set +a
    for s in fetch export push; do bash <CHECKOUT>/scripts/dashboard/publish.sh --stage "$s" --dry-run || break; done)
   ```

   It must print no `ALERT` line and end with `dashboard: dry run, dashboard-data built locally at <commit> ...`.
6. Copy the three service templates and the timer into `~/.config/systemd/user/`, replace every `<PLACEHOLDER>` in
   the copies, then `systemctl --user daemon-reload` and `systemd-analyze --user verify` on each copy.
7. Check that the sandbox is in force (next section but one). Do not go on until it is.
8. A user timer runs only while the user's manager runs: if the user is not always logged in, enable lingering
   (`loginctl enable-linger <user>`).
9. `systemctl --user enable --now dashboard-publish.timer`.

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

The mount settings of the units (`ProtectHome=`, `ProtectSystem=`, the binds, `InaccessiblePaths=`, `ProtectProc=`)
need user namespaces. A user manager that cannot create them skips those settings without failing the unit; it logs
`... proceeding without` for `PrivateNetwork=`. The socket settings (`RestrictAddressFamilies=`) use seccomp and hold
either way. So:

- The export stage checks it itself: a real run refuses with `ALERT dashboard | the export can write the checkout or
  in/, or see the home .config: no sandbox, nothing run | ...` when its sandbox is not in force. The whole run then
  stops before the push.
- Before you enable the timer, run a probe with the fetch unit's settings and look for `home-hidden` and `no-bus`:

  ```bash
  systemd-run --user --collect --wait --pipe -p ProtectHome=tmpfs -p 'RestrictAddressFamilies=AF_INET AF_INET6' \
      -p "InaccessiblePaths=-$XDG_RUNTIME_DIR/bus" /bin/sh -c '[ -e "$HOME/.config" ] && echo home-visible ||
      echo home-hidden; [ -e "$XDG_RUNTIME_DIR/bus" ] && echo bus-visible || echo no-bus'
  ```

  With `AF_UNIX` denied, a visible bus path cannot be connected to, so the token stages stay closed to the bus even
  where the mount settings are skipped. They do not then hide other files of the user from git and gh. If the probe
  shows `home-visible`, run the units under a manager that has user namespaces before you rely on that.
- The token stages need name resolution without `AF_UNIX`. A host whose `/etc/nsswitch.conf` resolves names through
  `resolve` (systemd-resolved's socket) fails the fetch with a `git fetch failed` ALERT; use `dns` there.
- A probe must use `--collect`, so that a failed probe does not stay in `systemctl --user --failed`.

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
- **Who sees a failure:** a failed stage stays failed and shows in `systemctl --user --failed`; its `ALERT` line is in
  that unit's journal. Nothing in this repository sends the alert further. The operator reads the journals after each
  scheduled run (08:35 and 20:35 UTC), or connects failed units to the host's own alerting. `systemctl --user
  reset-failed <unit>` clears a failure once it is understood.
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
