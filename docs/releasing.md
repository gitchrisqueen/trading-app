# Releasing

Releases are automatic, hourly and batched. Merging to master never publishes by itself.

## How a release happens

`.github/workflows/release.yml` runs at minute 17 of every hour, and on demand (Actions tab, Release,
Run workflow). A cheap first job checks two things and stops before any install if either fails:

1. master has at least one releasable commit since the newest `v*` tag: `feat`, `fix`, `perf`, a
   `!` breaking marker, or a `BREAKING CHANGE:` footer.
2. The newest "TradingApp Workflow CI" push run on master HEAD succeeded. A run that is still going,
   failed, or missing (a docs-only HEAD commit has no Jest run) means "not yet"; the next hour tries again.

When both hold, the release job runs `semantic-release`, which picks the version, pushes tag `vX.Y.Z` and
creates a GitHub Release with generated notes. A third job then builds the image from that tag's commit,
runs the smoke test (`test -f lib/app.js`), and pushes `frostbyte07/btc-trading-app:vX.Y.Z` and `:latest`
with OCI revision and version labels.

There is no release PR, no commit pushed back to master and no npm publish. Several merges in one hour
become one release.

## PR titles drive the version

The repository squash-merges, so the PR title becomes the commit subject (for a PR with a single commit,
the commit message is used instead; `pr-title.yml` checks both). Use `type(scope): summary`.

| Type | Bump |
|---|---|
| `feat` | minor |
| `fix`, `perf` | patch |
| any type with `!`, or a `BREAKING CHANGE:` footer | major |
| `refactor`, `test`, `docs`, `build`, `ci`, `chore`, `revert` | no release |

## First version

No `v*` tag exists yet and `package.json` says `0.1.1`. semantic-release ignores that field and cuts
`v1.0.0` as the first release from the existing history. After that it follows the table. To start lower,
push a one-time tag (for example `v0.1.1`) on a commit that already has a green Jest run on master
before the first release runs; semantic-release then counts from there.

## Run it by hand

Actions, Release, Run workflow, branch `master`. The same two checks apply. Nothing is released if
there is nothing to release or Jest is not green on HEAD.

If a tag and GitHub Release exist but the image push failed, the hourly job will not retry (there are
no new commits since the tag). Run the workflow with `republish_tag` set to that tag, for example `v1.2.3`.
It checks the tag is on master and was tested, refuses if the image already exists on the registry, and
moves `:latest` only when the tag is the newest.

## Undo a release

1. Delete the GitHub Release (Releases page, or `gh release delete vX.Y.Z`).
2. Delete the tag (`gh api -X DELETE repos/gitchrisqueen/trading-app/git/refs/tags/vX.Y.Z`). Without this,
   semantic-release still counts the version as taken.
3. Re-point `latest` at the previous good image. In a shell that is logged in to Docker Hub:
   `docker pull frostbyte07/btc-trading-app:vPREVIOUS`, then
   `docker tag frostbyte07/btc-trading-app:vPREVIOUS frostbyte07/btc-trading-app:latest`, then
   `docker push frostbyte07/btc-trading-app:latest`. Optionally delete the bad `vX.Y.Z` image tag on
   Docker Hub.
4. The commits stay on master. To stop them shipping again, merge a revert PR, or note that the next
   release will include any new `feat` or `fix` merged after it.

A deleted tag leaves the commit releasable again, so the next hourly run would cut the same version
again. Merge the revert first, or pause the workflow (Actions, Release, Disable workflow), then undo.

## Notes

- Only `release.yml` publishes the image. `docker.yml` builds on pull requests and never pushes. A tag
  pushed by hand does not publish an image.
- Tags created with `GITHUB_TOKEN` do not start other workflows, which is why the image is built
  inside `release.yml`.
- semantic-release and its plugins are pinned to exact versions in `package.json`; the lockfile
  carries the integrity hashes. Release config is `.releaserc.json` (commit-analyzer,
  release-notes-generator and github plugins only).
- The pre-check regex lives in `scripts/ci/is-releasable.sh` and is covered by
  `__tests__/ci.release-classifier.unit.test.js`.
