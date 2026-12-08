#!/usr/bin/env bash
#
# Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
#
# Publishes the test dashboard's data (issue #533, part of #530; site/README.md). Runs in a dedicated plain clone of
# this repository, normally from dashboard-publish.timer at 08:35 and 20:35 UTC.
#
#   scripts/dashboard/publish.sh [--dry-run]
#
# In order:
#   1. refuses a checkout with any modified or untracked file (git status --porcelain must print nothing);
#   2. fetches origin and checks out DASHBOARD_REVIEWED_COMMIT, which must be on origin/master (never a blind pull);
#   3. fetches the #418 body with gh, then runs scripts/dashboard/export.js on the read-only state files and the
#      private denylist, without the push credential in its environment;
#   4. commits dashboard.json as the only file of a new parentless commit and points dashboard-data at it, so the
#      public branch never keeps old data; pushes it with --force-with-lease, then starts the Pages workflow;
#   5. checks that the published dashboard.json is at most 13 hours old.
# Any failure prints one line `ALERT dashboard | <what> | <next action>` to standard error and exits 1 (2 for a usage
# error). --dry-run does everything except the push and the workflow start: it leaves the commit on the local
# dashboard-data branch for inspection.
#
# Configuration, all from the unit's EnvironmentFile (never from the repository):
#   DASHBOARD_REVIEWED_COMMIT  the 40-hex commit to run, merged on origin/master
#   DASHBOARD_PAPER_LEDGER     the carry paper ledger (file or folder)       } read only
#   DASHBOARD_WATCH_STATUS     the carry watcher's status file                } read only
#   DASHBOARD_TESTNET_LOG      the carry testnet order log                    } read only
#   DASHBOARD_DENYLIST         the private denylist (sha256 lines, docs/dashboard.md)
#   DASHBOARD_NODE             the absolute path of node (default: node on PATH)
#   GH_TOKEN                   the push credential; needed without --dry-run
#   DASHBOARD_NOW              tests only, with --dry-run: the clock, as an ISO time

# Everything runs inside main, which bash reads whole before it starts: step 2 may replace this file on disk. Every
# step checks its own result (no set -e), so each failure gives exactly one ALERT line.
work=''
trap 'if [ -n "$work" ]; then rm -rf "$work"; fi' EXIT

main() {
    set -uo pipefail
    local repo='gitchrisqueen/trading-app'
    local max_age_s=$((13 * 3600))
    local again='then run scripts/dashboard/publish.sh --dry-run'
    local dry=0
    if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != '--dry-run' ]; }; then
        echo 'usage: scripts/dashboard/publish.sh [--dry-run]' >&2
        return 2
    fi
    [ "$#" -eq 1 ] && dry=1

    local root
    root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)" || return 2
    # No hook and no fsmonitor program runs, whatever the checkout's configuration says: either would see GH_TOKEN.
    g() { GIT_TERMINAL_PROMPT=0 git -C "$root" -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
    alert() { echo "ALERT dashboard | $1 | $2" >&2; }

    # 1. A clean plain clone.
    [ -d "$root/.git" ] || { alert 'the checkout is not a plain clone' 'clone the repository afresh'; return 1; }
    local dirty
    dirty="$(g status --porcelain)" || { alert 'git status failed' "check the checkout, $again"; return 1; }
    [ -z "$dirty" ] || { alert 'the checkout has a modified or untracked file' "clean it, $again"; return 1; }

    # Configuration.
    local commit="${DASHBOARD_REVIEWED_COMMIT:-}" node="${DASHBOARD_NODE:-node}" now="${DASHBOARD_NOW:-}" v
    [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { alert 'DASHBOARD_REVIEWED_COMMIT is not a 40-hex commit' \
        "set it in the EnvironmentFile, $again"; return 1; }
    for v in DASHBOARD_PAPER_LEDGER DASHBOARD_WATCH_STATUS DASHBOARD_TESTNET_LOG DASHBOARD_DENYLIST; do
        [ -n "${!v:-}" ] || { alert "$v is not set" "set it in the EnvironmentFile, $again"; return 1; }
    done
    if [ "$dry" -eq 0 ]; then
        [ -z "$now" ] || { alert 'DASHBOARD_NOW is set outside --dry-run' 'remove it from the environment'; return 1; }
        [ -n "${GH_TOKEN:-}" ] || { alert 'GH_TOKEN is not set' "set it in the EnvironmentFile, $again"; return 1; }
        case "$(g remote get-url origin)" in
            "https://github.com/$repo" | "https://github.com/$repo.git") ;;
            *) alert "origin is not https://github.com/$repo" 'clone the repository afresh'; return 1 ;;
        esac
    fi

    # 2. The reviewed commit, never a blind pull.
    g fetch --quiet --no-tags origin || { alert 'git fetch failed' "check the network, $again"; return 1; }
    g merge-base --is-ancestor "$commit" refs/remotes/origin/master 2>/dev/null ||
        { alert 'DASHBOARD_REVIEWED_COMMIT is not on origin/master' 'set a merged, reviewed commit'; return 1; }
    g checkout --quiet --detach "$commit" || { alert 'git checkout failed' "check the checkout, $again"; return 1; }

    # 3. The export, in a private scratch folder. gh needs the token to read the issue; the exporter never sees it.
    work="$(mktemp -d)" || { alert 'no scratch folder' "check the temporary folder, $again"; return 1; }
    if ! gh issue view 418 -R "$repo" --json body > "$work/issue418.json"; then
        rm -f "$work/issue418.json"
        echo 'dashboard: the #418 body was not fetched; the futures card says so' >&2
    fi
    local rc=0
    (cd "$root" && env -u GH_TOKEN -u GITHUB_TOKEN "$node" scripts/dashboard/export.js \
        --paper-ledger "$DASHBOARD_PAPER_LEDGER" --watch-status "$DASHBOARD_WATCH_STATUS" \
        --testnet-log "$DASHBOARD_TESTNET_LOG" --issue418-json "$work/issue418.json" \
        --denylist "$DASHBOARD_DENYLIST" --out "$work/dashboard.json" ${now:+--now "$now"}) || rc=$?
    [ "$rc" -eq 0 ] || { alert "export refused (exit $rc), nothing published" \
        "read the dashboard export line above, fix the input or the denylist, $again"; return 1; }

    # Seconds since generated_at of the dashboard.json on standard input; "bad" when it has none.
    age_of() {
        env -u GH_TOKEN "$node" -e '
            let t = NaN;
            try { t = Date.parse(JSON.parse(require("fs").readFileSync(0, "utf8")).generated_at); } catch (e) {}
            const now = process.argv[1] ? Date.parse(process.argv[1]) : Date.now();
            console.log(Number.isFinite(t) && Number.isFinite(now) ? Math.floor((now - t) / 1000) : "bad");' "$now"
    }
    fresh() { [[ "$1" =~ ^-?[0-9]+$ ]] && [ "$1" -le "$max_age_s" ]; }
    local age
    age="$(age_of < "$work/dashboard.json")"
    fresh "$age" || { alert "the export's generated_at is older than 13 hours ($age s), nothing published" \
        "check the clock, $again"; return 1; }

    # 4. One file, no parent: built with plumbing, so the checkout's files and index stay untouched.
    local blob tree data lease who='dashboard-publish' mail='dashboard-publish@users.noreply.github.com'
    blob="$(g hash-object -w -- "$work/dashboard.json")" &&
        tree="$(printf '100644 blob %s\tdashboard.json\n' "$blob" | g mktree)" &&
        data="$(GIT_AUTHOR_NAME="$who" GIT_AUTHOR_EMAIL="$mail" GIT_COMMITTER_NAME="$who" \
            GIT_COMMITTER_EMAIL="$mail" g commit-tree "$tree" -m "dashboard data from $commit")" &&
        g update-ref refs/heads/dashboard-data "$data" ||
        { alert 'the data commit could not be built' "check the checkout, $again"; return 1; }
    lease="$(g rev-parse --quiet --verify refs/remotes/origin/dashboard-data)"

    local published=refs/heads/dashboard-data
    if [ "$dry" -eq 1 ]; then
        echo "dashboard: dry run, dashboard-data built locally at $data (one file, no parent); nothing pushed" >&2
    else
        # The token reaches git only through this helper's environment, never its command line.
        # shellcheck disable=SC2016
        g -c credential.helper= \
            -c 'credential.helper=!f() { echo username=x-access-token; echo "password=${GH_TOKEN}"; }; f' \
            push --quiet --force-with-lease="refs/heads/dashboard-data:$lease" origin \
            "$data:refs/heads/dashboard-data" ||
            { alert 'the push failed; the old data stays live' "check GH_TOKEN and the branch, $again"; return 1; }
        gh workflow run pages.yml -R "$repo" --ref master > /dev/null ||
            { alert 'the data is pushed but the Pages workflow did not start' \
                'start it by hand: Actions, Pages, Run workflow'; return 1; }
        g fetch --quiet --no-tags origin dashboard-data ||
            { alert 'git fetch of dashboard-data failed' "check the network, $again"; return 1; }
        published=FETCH_HEAD
    fi

    # 5. What is (in a dry run: would be) published: one file, at most 13 hours old.
    [ "$(g ls-tree --name-only "$published")" = 'dashboard.json' ] ||
        { alert 'dashboard-data holds more than dashboard.json' 'overwrite it with a fresh run'; return 1; }
    age="$(g cat-file blob "$published:dashboard.json" | age_of)"
    fresh "$age" || { alert "the published generated_at is older than 13 hours ($age s)" \
        "read the lines above, $again"; return 1; }
    echo "dashboard: the published dashboard.json is $age s old" >&2
}

main "$@"; exit $?
