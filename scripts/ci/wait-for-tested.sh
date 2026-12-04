#!/usr/bin/env bash
# Usage: wait-for-tested.sh [--interval SECONDS] [--limit SECONDS] COMMIT
# Waits for the Jest push run that vouches for COMMIT (master HEAD) and prints ONE line on stdout:
#   go <sha> <status>:<conclusion> <head>
#                                      Jest finished green on <sha>. <head> is master HEAD, which is
#                                      the commit to release (<sha> differs for a docs-only HEAD).
#   skip <sha> <reason>                Do not release. <reason> is the state, or a short phrase.
# <sha> is the commit that was judged, which is not COMMIT when master moved during the wait.
# Progress and the reasons go to stderr. Needs REPO (owner/name) and GH_TOKEN, runs inside a full
# clone, and uses scripts/ci/tested-state.sh for the "which run vouches" rule (docs-only borrowing).
#
# Rules:
#   - queued, pending, requested, waiting or in_progress: poll every --interval seconds (default 30)
#     until --limit seconds have passed (default 1200, 20 minutes), then skip with a time-limit reason.
#   - completed:success goes. Any other completed conclusion skips. No run at all skips, as before.
#   - master is read before each decision. If it moved, the wait restarts ONCE on the new HEAD inside
#     the same overall limit. A second move skips. A release never goes out on a HEAD that is not
#     master HEAD, and never without its own (or a docs-only-borrowed) green Jest run.
set -eu

interval=30
limit=1200
while [ "$#" -gt 0 ]; do
  case $1 in
    --interval) interval=$2; shift 2 ;;
    --limit) limit=$2; shift 2 ;;
    --) shift; break ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ "$#" -eq 1 ] || { echo "usage: wait-for-tested.sh [--interval S] [--limit S] COMMIT" >&2; exit 2; }
case $interval$limit in *[!0-9]*|'') echo "--interval and --limit are whole seconds" >&2; exit 2 ;; esac

target=$1
here=$(cd "$(dirname "$0")" && pwd)

master_head() {
  gh api "repos/$REPO/branches/master" --jq '.commit.sha'
}

start=$SECONDS
moves=0

while :; do
  # tested-state.sh walks first-parent history, so the commit has to be in the clone.
  if ! git cat-file -e "${target}^{commit}" 2>/dev/null; then
    git fetch -q origin master
  fi

  head_now=$(master_head)
  if [ "$head_now" != "$target" ]; then
    if [ "$moves" -ge 1 ]; then
      echo "master moved again to $head_now during the wait. Not releasing $target. The next run decides." >&2
      echo "skip $target master-moved"
      exit 0
    fi
    moves=1
    echo "master moved from $target to $head_now during the wait. Restarting once on the new HEAD." >&2
    target=$head_now
    continue
  fi

  tested=$(bash "$here/tested-state.sh" "$target")
  state=${tested#* }
  if [ -z "$tested" ]; then state=""; fi
  judged=${tested%% *}
  [ -n "$tested" ] || judged=$target

  case $state in
    queued:*|pending:*|requested:*|waiting:*|in_progress:*)
      elapsed=$((SECONDS - start))
      if [ "$elapsed" -ge "$limit" ]; then
        echo "Jest on master is still '$state' for $judged after ${elapsed}s (limit ${limit}s)." >&2
        echo "The next run tries again." >&2
        echo "skip $judged time-limit:$state"
        exit 0
      fi
      echo "Jest on master is '$state' for $judged. Polling again in ${interval}s (${elapsed}s of ${limit}s used)." >&2
      sleep "$interval"
      ;;
    completed:success)
      # Read master again: it may have moved while the run finished. A move goes back to the top,
      # which restarts once or skips. The release job checks this again after the pre-check.
      if [ "$(master_head)" != "$target" ]; then
        continue
      fi
      echo "go $judged $state $target"
      exit 0
      ;;
    *)
      echo "Jest on master is '${state:-missing}' for $judged, not completed:success." >&2
      echo "skip $judged ${state:-missing}"
      exit 0
      ;;
  esac
done
