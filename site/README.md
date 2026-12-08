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

1. `scripts/dashboard/publish.sh` (from `scripts/dashboard/systemd/dashboard-publish.timer`, at 08:35 and 20:35 UTC)
   exports the file, commits it as the only file of a new commit with no parent, and force-pushes that commit to
   `dashboard-data` with `--force-with-lease`. The branch therefore holds one commit and no history of old data.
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

`scripts/dashboard/publish.sh [--dry-run]` and the unit templates in `scripts/dashboard/systemd/`. The script's header
lists its steps and settings. In short:

- It runs in a dedicated plain clone of the repository, used for nothing else, and refuses to run when `git status
  --porcelain` prints anything.
- It runs only `DASHBOARD_REVIEWED_COMMIT`, a commit already on `origin/master`: it fetches and checks that commit
  out, and never pulls.
- The state of the tests is read only. The unit binds those folders read-only, so the publisher cannot change a
  running test.
- Any failure prints one line, `ALERT dashboard | <what> | <next action>`, and exits non-zero. This covers a refused
  export, a dirty checkout, a failed push, and a `generated_at` older than 13 hours, either in the new export (nothing
  is pushed) or on the branch at the end of the run.
- The timer never starts a run in the 07:50 to 08:15 UTC window in which the carry tests decide. `Persistent=false`,
  so a run missed while the host was down is not made up at boot.
- `--dry-run` does everything except the push and the workflow start, and leaves the commit on a local
  `dashboard-data` branch to inspect. Always try a change with `--dry-run` first.
- Install the timer only after `.github/workflows/pages.yml` is on `master` and Pages is on: until then the
  workflow start fails and every run ends with an `ALERT` line.

### The credential

`GH_TOKEN` in the unit's EnvironmentFile (mode 0600) is the only credential, and it is written nowhere else. Use a
fine-grained personal access token limited to this one repository, with these permissions only: Contents read and
write (to push `dashboard-data`), Actions read and write (to start the Pages workflow) and Issues read (for the #418
body). The script hands it to git only through a credential helper's environment, with git hooks and fsmonitor
programs turned off, and never to the exporter.

## Rolling back a bad publish

- **Bad data, not a leak:** run the publisher again once the cause is fixed; the new commit replaces the old one.
  To show older data instead, push an earlier `dashboard.json` as a one-file commit to `dashboard-data`, then run the
  Pages workflow (Actions, Pages, Run workflow).
- **A leak:** turn Pages off first (Settings, Pages), then fix and publish again as above. A force-push does not erase
  the old commit from GitHub at once: it can stay reachable by its id. Treat anything published as public.
- **Stop publishing:** stop and disable `dashboard-publish.timer`. Deleting `dashboard-data` and re-running the
  workflow puts the page back on the SAMPLE.
