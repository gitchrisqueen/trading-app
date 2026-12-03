#!/usr/bin/env bash
# Reads ONE commit message on stdin. Exit 0 if it should cut a release, 1 if not.
#
# Releasable: type feat, fix or perf, a breaking `!` on any type, a `BREAKING CHANGE:` footer,
# or a GitHub-style `Revert "..."` subject. Everything else (refactor, test, docs, build, ci,
# chore, revert:) does not release.
#
# This is a deliberately wide pre-check, not the release decision. semantic-release's
# commit-analyzer makes the real call; a false yes only costs one checkout and an install.
# A false no would hide a release, so when in doubt this says yes.
set -u

msg=$(cat)
subject=${msg%%$'\n'*}

# type(scope)!: description. Scope allows any character but a closing parenthesis.
if printf '%s\n' "$subject" | grep -Eq '^(feat|fix|perf)(\([^)]*\))?!?: .+'; then
  exit 0
fi
if printf '%s\n' "$subject" | grep -Eq '^[a-z]+(\([^)]*\))?!: .+'; then
  exit 0
fi
if printf '%s\n' "$subject" | grep -Eq '^Revert "'; then
  exit 0
fi
# Footer or body line: BREAKING CHANGE: ... / BREAKING-CHANGE: ...
if printf '%s\n' "$msg" | grep -Eq '^BREAKING[ -]CHANGE(:| )'; then
  exit 0
fi
exit 1
