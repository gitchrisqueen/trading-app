#!/usr/bin/env bash
# Usage: tested-state.sh COMMIT
# Prints "<sha> <status>:<conclusion>" for the commit whose Jest push run vouches for COMMIT, or
# prints nothing when none does. Needs REPO (owner/name) and GH_TOKEN, runs inside a full clone.
#
# The Jest workflow (tradingapp_workflow.yml) skips pushes that change only markdown, docs/ or
# wiki/, so a docs-only COMMIT has no run of its own. Then the newest earlier commit that has a run
# stands in for it, but only when everything between that commit and COMMIT is docs-only, so the code
# is the tested code. It looks back at most 25 first-parent commits.
set -eu

target=$1

jest_state() {
  # "status:conclusion" of the NEWEST Jest push run on master for the commit ($1), for example
  # "completed:success" or "in_progress:". Empty when the commit has no run.
  gh api "repos/$REPO/actions/workflows/tradingapp_workflow.yml/runs?branch=master&event=push&head_sha=$1&per_page=1" \
    --jq '.workflow_runs[0] | if . == null then "" else "\(.status):\(.conclusion // "")" end'
}

for c in $(git rev-list --first-parent -n 25 "$target"); do
  if [ "$c" != "$target" ]; then
    # No pipe, and no rename detection: a rename from code into docs/ lists the old path too, so
    # it counts as a code change. A git failure stops the script (set -e) instead of reading as docs-only.
    changed=$(git diff --name-only --no-renames "$c" "$target")
    # An empty list (identical trees, for example a revert pair) is docs-only: nothing changed.
    if [ -n "$changed" ] && grep -Evq '(\.md$|^docs/|^wiki/)' <<<"$changed"; then
      exit 0
    fi
  fi
  state=$(jest_state "$c")
  if [ -n "$state" ]; then
    echo "$c $state"
    exit 0
  fi
done
exit 0
