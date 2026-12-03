# Agent-PR metrics

This repo is built by AI coding agents working from written task briefs. We do not run a full A/B
evaluation of brief wording: there are too few tasks to measure a difference. Instead, one script
reports cheap per-PR signals, so we can see whether a change in how briefs are written moves them.

The script only reads from the GitHub REST API. It never comments, labels or opens issues.

## Run it

Needs Node 18 or later (built-in `fetch`) and no extra dependency.

```bash
npm run metrics:prs -- --since 2026-11-01
npm run metrics:prs -- --since 2026-11-01 --format csv > prs.csv
npm run metrics:prs -- --format json --rounds-file rounds.json
```

| Option | Meaning |
|---|---|
| `--repo owner/name` | Repository. Default: `repository.url` in `package.json`. |
| `--since <date>` | Only PRs merged on or after this date (UTC). Default: all. |
| `--rounds-file <json>` | Optional. `{"93": 2, "94": 1}` maps PR number to review rounds. |
| `--format csv\|json\|md` | Output on stdout. Default `md`: one table and one summary line. |
| `--include-bots` | Include bot-authored PRs. Excluded by default. |

`GITHUB_TOKEN` or `GH_TOKEN` is optional for a public repo. Without one the API allows 60 requests per
hour, and the script prints a note on stderr. Each merged PR costs at least four requests, so a larger range
needs a token. When the limit is hit the script stops with exit code 3 and says when it resets.
Progress notes and warnings go to stderr, the report goes to stdout. Exit codes: 0 done, 1 error, 3 rate
limited. A rate-limit stop prints nothing partial, so rerun with a token or a later `--since`.

Every list call is capped at 30 pages of 100 (the per-branch workflow-run lookup at 3 pages). If a cap is
hit the script prints `warning: hit the page cap ...` on stderr and the report is incomplete for that call.

Rows are ordered by merge time, then PR number, so two runs over the same data give the same output.

## Metrics

| Column | Meaning |
|---|---|
| `number`, `title`, `author` | The PR. |
| `task_id` | Task id such as `T07`, `E02` or `V01a`, from the title, else the branch name. Empty if neither has one. |
| `opened_at`, `merged_at` | ISO times from GitHub. |
| `hours_to_merge` | Merge time minus open time, in hours, two decimals. |
| `commits` | Commits in the PR. |
| `rework_commits` | Commits dated after the PR was opened: work done in response to CI or review. |
| `additions`, `deletions`, `changed_files` | Diff size as GitHub reports it. |
| `first_push_ci` | CI result on the PR's first commit: `success`, `failure` or `unknown`. |
| `failed_ci_runs` | Failed workflow runs of this PR that ended before the merge. |
| `escaped_defects` | Issues labelled `bug` whose body names `#<this PR>`. |
| `review_rounds` | From `--rounds-file`. Empty without it. |
| `brief` | Tag from a `Brief: <tag>` line in the PR body. Empty if the line is absent. |

To tag a PR, put one line `Brief: <tag>` in its body, for example `Brief: checklist-v2`.

The summary line gives the median hours to merge, rework commits, lines changed (additions plus
deletions) and review rounds, each with its sample size `n`, then the first-push CI pass rate, then
the escaped-defect total. The pass rate is passed divided by known results. `unknown` PRs are left out
of the rate and counted next to it.

## Limits

- **Small samples.** A repo with a few dozen PRs gives medians that move with one outlier. Read the
  `n` next to each figure, and treat a change as a hint until it repeats.
- **Bot PRs are excluded** (Dependabot, Renovate and any account whose type is `Bot` or whose login
  ends in `[bot]`), because they do not come from a brief. Use `--include-bots` to count them.
- **`unknown` first-push CI.** The result is `unknown`, never a guess, when the first commit has no
  check runs, a run is still going or was cancelled, or the check runs could not be fetched. A
  failure anywhere in the first commit's checks is `failure` even if other runs are unfinished.
  Check runs can age out of GitHub's retention, so old PRs may turn `unknown`.
- **First push means first commit.** The result is the CI on the first commit in the PR's commit list.
  If the author pushed several commits at once, CI on the first commit may not have run at all.
- **Rework uses commit dates.** A rebase or amend rewrites dates and can make `rework_commits` too high
  or too low. It counts commits, not pushes.
- **`failed_ci_runs`** counts distinct workflow runs on the PR's branch whose head SHA is one of the
  PR's commits, or that list the PR. Cancelled runs are not failures, which keeps runs superseded by
  a newer push out of the count. The script reads at most 300 runs per branch. If the runs cannot be
  read the column is empty.
- **Escaped defects** are attributed by a `#<n>` in the issue body. A defect filed without that
  reference is missed, and an issue naming two PRs counts once for each. Pull requests are never
  counted, even with a `bug` label. A reference to a PR that is not in the report is ignored.
- **`--since` stops early.** The closed-PR list is read newest activity first and reading stops at the first
  page where every PR was last updated before `--since`. A PR merged in range but untouched since sits
  on an earlier page than that, so this is safe in practice, but it is a shortcut, not a guarantee.
- **Not a service.** Nothing runs it on a schedule and it has no owner: whoever is revising how briefs are
  written runs it by hand before and after the change. Node 18 or later is required (built-in `fetch`);
  the script says so and exits 1 on older Node.
- **Review rounds live outside the repo.** The script works without them. When given, the file is
  trusted as is, apart from a check that every key is a PR number and every value is a number.
- **Per-PR figures describe the PR, not the author.** They are inputs for a brief-wording discussion.
  They do not rank agents or people.
