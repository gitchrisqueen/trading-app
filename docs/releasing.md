# Releasing

Releases are automatic, hourly and batched. Merging to master never publishes by itself.

## How a release happens

`.github/workflows/release.yml` runs at minute 17 of every hour, and on demand (Actions tab, Release,
Run workflow, branch master). A cheap first job checks two things and stops before any install if either fails:

1. master has at least one releasable commit since the newest `v*` tag: `feat`, `fix`, `perf`, a
   `!` breaking marker, or a `BREAKING CHANGE:` footer.
2. Jest passed on master HEAD: the newest "TradingApp Workflow CI" push run for HEAD is `completed:success`.
   That workflow skips pushes that change only markdown, `docs/` or `wiki/`, so a docs-only HEAD has no run
   of its own. In that case the newest earlier commit that has a run stands in for it, but only when
   everything between that commit and HEAD is docs-only (looks back at most 25 first-parent commits;
   a rename of a code file into `docs/` counts as a code change). `scripts/ci/tested-state.sh` does this.
   A run that is queued, pending, requested or in progress is waited for: the pre-check polls every 30 s
   for up to 20 minutes, then decides (`scripts/ci/wait-for-tested.sh`, `--interval` and `--limit` set
   the two numbers). `completed: success` goes on, after one more check that master has not moved. Any
   other conclusion skips. If the 20 minutes pass first, it skips with a notice and the next hour tries
   again. If master moves during the wait, the wait restarts once on the new HEAD inside the same 20
   minutes. A second move skips. The wait costs at most about 20 Actions minutes per hour, and only while
   Jest is running. A run that failed, was cancelled or was skipped stays "not yet" until Jest is re-run on
   that commit (Actions, TradingApp Workflow CI, Re-run) or a newer commit lands. The pre-check job's
   `timeout-minutes` is 30 for this reason.
   A skip is a green run with one notice, `... but not releasing: <reason> (judged <sha>)`. The reasons:
   `missing` (no Jest run vouches for HEAD, for example right after a push), `completed:<conclusion>`
   (`failure`, `cancelled`, `skipped`), `time-limit:<state>` (still running after 20 minutes) and
   `master-moved` (master moved a second time). A `gh` or `git` error during the wait fails the pre-check
   step red, because the script runs under `set -e`: nothing is released, and the next hour decides again.

When both hold, the release job runs `semantic-release`, which picks the version, pushes tag `vX.Y.Z` and
creates a GitHub Release with generated notes. The pre-check is deliberately a little wider than
semantic-release (for example it also counts GitHub `Revert "..."` subjects). If semantic-release then
finds nothing to release, the run ends green with no tag and no image. That is a normal outcome.
A third job builds the image from the tag's commit, runs the smoke test (`test -f lib/app.js`),
and pushes `frostbyte07/btc-trading-app:vX.Y.Z` and `:latest` with OCI revision and version labels.

There is no release PR, no commit pushed back to master and no npm publish. Several merges in one hour
become one release. Images were previously tagged `X.Y.Z` for a human-pushed tag; they are now `vX.Y.Z`.

## PR titles drive the version

The repository squash-merges. A multi-commit PR is squashed with the PR title as the subject; a PR with a
single commit uses that commit's message (`squash_merge_commit_title: COMMIT_OR_PR_TITLE`).
`pr-title.yml` checks the title, and the commit subject too when the PR has exactly one commit. Use
`type(scope): summary`.

| Type | Bump |
|---|---|
| `feat` | minor |
| `fix`, `perf` | patch |
| any type with `!`, or a `BREAKING CHANGE:` footer | major |
| `refactor`, `test`, `docs`, `build`, `ci`, `chore`, `revert` | no release |

The squash body lists every commit message of the PR. A `BREAKING CHANGE:` line in any of them can force
a major bump, and release notes quote commit text, so read the squash message before merging.

## Prerequisites

- Repository secret `DOCKERHUB_TOKEN` (Docker Hub user `frostbyte07`). Only the `image` job reads it.
- Actions enabled, and the default workflow permissions may stay read-only: each job asks for what it needs.
- No ruleset on `v*` tags that blocks creation by `github-actions`. The branch ruleset on master does not
  cover tags; semantic-release only pushes a tag and creates a Release, never a commit.
- To undo by hand: `gh` logged in with repo write access, and a Docker Hub login for `frostbyte07`.
- GitHub turns off scheduled workflows after 60 days without repository activity. If the hourly run
  stops, re-enable it on the Actions tab.

## First version

The baseline tag `v0.1.1` already exists on master (commit `3d3962aa893e`), so the first automatic release
counts from it: a `feat` after it gives `v0.2.0`, a `fix` or `perf` gives `v0.1.2`, and a breaking change
gives `v1.0.0`. Commits before the tag never release. Nothing else has to be done before merging.

- The baseline has no GitHub Release yet, so each hourly run prints a warning that `v0.1.1` has no Release.
  Create one to silence it: `gh release create v0.1.1 --verify-tag --notes baseline`. A baseline has no
  image. The baseline Release shows as GitHub's "Latest" until the first real release.
- Before merging, check that no commit in the PR carries a `BREAKING CHANGE:` line (it would release
  `v1.0.0`): `git log origin/master..HEAD --format=%B | grep -E '^BREAKING[ -]CHANGE'` must print nothing
  (run it on the PR branch).
- To hold releases after the merge (for example to review the first release by hand), disable the Release
  workflow (Actions, Release, Disable workflow, or `gh workflow disable release.yml`) and re-enable it when
  ready.
- Running the workflow by hand with only non-releasable commits after the tag gives a skipped `release`
  job and a green run.

### Undo a baseline tag

A baseline has no image. Delete the Release if you made one (`gh release delete v0.1.1`) and delete the
tag (`gh api -X DELETE repos/gitchrisqueen/trading-app/git/refs/tags/v0.1.1`). No Docker Hub step. With
the tag gone, the next run behaves as if no baseline existed, so disable the workflow first if that
would release.

## If something fails

The pre-check logs a notice when it decides not to release (and the release job logs one when
semantic-release finds nothing). How a failure behaves depends on when it happens:

- Before the tag exists (tag push refused, install failure): the run is red and repeats every hour
  until fixed. A refused tag push usually means a tag ruleset or restricted Actions permissions.
- After the tag exists (the GitHub Release call fails, or Docker login or push fails): the run is red
  once. Later hourly runs see no new commits since the tag and stay green, so nothing repeats. The
  pre-check adds a `::warning::` annotation on every run (even when it ends in "no releasable commit")
  while the newest tag has no GitHub Release, but a missing image is not detected. After any red Release run, open it the same day and use the table below.
  GitHub emails only the person who last changed the workflow, so the owner should watch the Actions tab.

After merge, run the workflow once by hand and watch it (with the `v0.1.1` baseline and only non-releasable
commits after it, expect a skipped `release` job and a green run).
To run the recovery path from a terminal:
`gh workflow run release.yml --ref master -f republish_tag=vX.Y.Z`.

State left behind by a failed run, and what to do:

| Tag | GitHub Release | Image `vX.Y.Z` | Action |
|---|---|---|---|
| yes | no | no | `gh release create vX.Y.Z --verify-tag --generate-notes`, then run the workflow with `republish_tag` |
| yes | yes | no | run the workflow with `republish_tag` = `vX.Y.Z` |
| yes | yes | yes, but `:latest` is older | `docker pull frostbyte07/btc-trading-app:vX.Y.Z`, `docker tag` it as `:latest`, `docker push` `:latest` |

`republish_tag` checks that the tag is on master and that a successful Jest push run vouches for its commit
(its own run, or for a docs-only commit the newest tested commit below it), refuses if
the image already exists, and moves `:latest` only when the tag is the newest. The hourly job never repairs
these states by itself, because there are no new commits since the tag.

## Undo a release

Preferred, and safest: roll forward.

1. Re-point `latest` at the previous good image: `docker pull frostbyte07/btc-trading-app:vPREVIOUS`,
   `docker tag frostbyte07/btc-trading-app:vPREVIOUS frostbyte07/btc-trading-app:latest`,
   `docker push frostbyte07/btc-trading-app:latest`.
2. Edit the bad GitHub Release and mark it as not the latest or add a warning.
3. Merge a `fix:` PR. The next hourly run cuts the next version and moves `latest` forward.

Full undo (remove the version completely):

1. Disable the Release workflow (Actions, Release, Disable workflow). Do this first: an hourly run between
   the later steps would otherwise cut the same version again. Check the Actions tab for a Release run that
   is still in progress and let it finish or cancel it before you go on.
2. Delete the GitHub Release (`gh release delete vX.Y.Z`).
3. Delete the tag (`gh api -X DELETE repos/gitchrisqueen/trading-app/git/refs/tags/vX.Y.Z`).
4. Delete the `vX.Y.Z` tag on Docker Hub (Docker Hub, repository `btc-trading-app`, Tags). This is required:
   the workflow refuses to push a version that already exists, so a re-cut would otherwise stop there.
5. Re-point `latest` as in the roll-forward step 1.
6. The bad commits are still on master and still count as releasable. Merge the fix (or a revert PR typed
   `fix:` or `feat:`, since `revert:` alone does not release), then re-enable the workflow. The next run
   cuts the version again, this time with the fix: `vX.Y.Z` if the fix does not raise the bump level,
   otherwise a higher one.

If the Docker Hub token leaks, rotate it on Docker Hub and in the repository secret, then compare the Hub
tag list with the GitHub Releases list; any tag without a Release is suspect.

## Notes

- Only `release.yml` publishes the image. `docker.yml` builds on pull requests and never pushes. A tag
  pushed by hand does not publish an image.
- Tags created with `GITHUB_TOKEN` do not start other workflows, which is why the image is built
  inside `release.yml`.
- semantic-release and its plugins live in their own package, `tools/release/` (`package.json` with exact
  pins, plus its own `package-lock.json` that carries the integrity hashes). The app's `package.json` and
  `package-lock.json` do not list them, so the app install and the Docker image are unaffected. The release job
  runs `npm ci --ignore-scripts --prefix tools/release` and then
  `tools/release/node_modules/.bin/semantic-release` from the repository root, which reads `.releaserc.json`.
  To bump a version, edit `tools/release/package.json`, run `npm install --package-lock-only
  --ignore-scripts` in that directory, and commit both files. Release config is `.releaserc.json`
  (commit-analyzer, release-notes-generator and github plugins only). The `description` field of
  `tools/release/package.json` explains why `@semantic-release/npm` is aliased away there, and how to undo it.
- The pre-check lives in `scripts/ci/` and its regex is covered by
  `__tests__/ci.release-classifier.unit.test.js`.
