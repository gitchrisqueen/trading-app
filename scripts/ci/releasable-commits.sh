#!/usr/bin/env bash
# Usage: releasable-commits.sh [RANGE]
# Prints the number of releasable commits in RANGE (default: since the newest v* tag that is an
# ancestor of HEAD, or the whole history when there is none). No npm needed.
set -eu

here=$(cd "$(dirname "$0")" && pwd)

if [ "$#" -ge 1 ]; then
  range=$1
else
  last=$(git tag -l 'v[0-9]*' --merged HEAD --sort=-v:refname | head -n 1)
  if [ -n "$last" ]; then
    range="$last..HEAD"
  else
    range="HEAD"
  fi
fi

count=0
for sha in $(git rev-list "$range"); do
  if git log -1 --format=%B "$sha" | "$here/is-releasable.sh"; then
    count=$((count + 1))
  fi
done
echo "$count"
