#!/usr/bin/env bash
#
# Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
#
# Publishes the test dashboard's data (issue #533, part of #530; site/README.md) in three stages, one systemd unit
# each, so that no JavaScript from the repository ever runs where the push credential is. The units run in a
# dedicated plain clone of this repository, from dashboard-publish.timer at 08:35 and 20:35 UTC.
#
#   scripts/dashboard/publish.sh --stage fetch|export|push [--dry-run]
#
#   fetch   (credential, network, no node) empties the state folder's in/ and out/; refuses a checkout with a
#           .git/config key outside the allowlist in config_ok or any modified or untracked file; in a real run
#           checks that origin is this repository on GitHub; fetches origin (pruned, so a deleted dashboard-data is
#           seen as deleted) and checks out DASHBOARD_REVIEWED_COMMIT, which must be on origin/master (never a blind
#           pull); writes in/fetched (the commit) and the #418 body to in/issue418.json.
#   export  (no credential, no network, the checkout and in/ read-only) runs scripts/dashboard/export.js on the
#           read-only state files, in/issue418.json and the private denylist, checks the result's sources (below)
#           and only then moves it to out/dashboard.json, which must be a regular file. A real run first refuses
#           when it can write the checkout or in/, see the home folder's .config, or read the environment or root of
#           any other process: the export is then isolated from the checkout, the bus and the network only, not from
#           its user's other files and processes, and must run under its own account (site/README.md). Ruling 297
#           accepts that risk on one host by a switch, DASHBOARD_EXPORT_ISOLATION (below). With or without it, the
#           export refuses GH_TOKEN, GITHUB_TOKEN or any variable whose name holds TOKEN, set in its environment.
#   push    (credential, network, no node) refuses unless out/dashboard.json is a regular file (not a symlink, nor
#           in a symlinked out/) newer than this run's in/fetched, which is at most an hour old; commits the file
#           as the only file of a new parentless commit, so the public branch never keeps old data; pushes that
#           commit to dashboard-data only, with --force-with-lease; fetches the branch back and checks that it
#           holds exactly the pushed blob; then starts the Pages workflow on master and waits for that run (at most
#           10 minutes); a run that fails, is cancelled or does not finish gets one fresh dispatch, never a rerun, and
#           a second failure is an ALERT. --dry-run builds the commit on the local dashboard-data branch and stops
#           there.
#
# Every stage refuses to start inside 07:50-08:15 UTC, when the carry tests decide (read with date -u; a clock that
# cannot be read counts as inside). The source check: generated_at is the export's own clock, so its 13-hour limit
# only catches a clock fault. What shows stale data is the sources. While the carry paper test is shown as running,
# the carry watcher's checked_at must be present and at most 3 hours old (it runs hourly), and the ledger must hold a
# record at most 26 hours old (it writes one every day, a decision or a missed-day alert). Any failure publishes
# nothing. A test that is waiting, ended or stopped leaves its sources idle, so they do not block.
# Any failure prints one line `ALERT dashboard | <what> | <next action>` to standard error and exits 1 (2 for a usage
# error).
#
# Configuration, all from the units (never from the repository):
#   DASHBOARD_REVIEWED_COMMIT  the 40-hex commit to run, merged on origin/master          } every stage
#   DASHBOARD_STATE_DIR        the absolute path of the folder that holds in/ and out/    }
#   DASHBOARD_PAPER_LEDGER     the carry paper ledger (file or folder)       } read only  } export only
#   DASHBOARD_WATCH_STATUS     the carry watcher's status file                } read only  }
#   DASHBOARD_TESTNET_LOG      the carry testnet order log                    } read only  }
#   DASHBOARD_DENYLIST         the private denylist (sha256 lines, docs/dashboard.md)      }
#   DASHBOARD_NODE             the absolute path of node (default: node on PATH)           }
#   DASHBOARD_EXPORT_ISOLATION export only, from the export unit's own EnvironmentFile: the value
#                              not-in-force-accepted-ruling-297 lets a real export run where the isolation check above
#                              fails, and prints one WARN line every run; any other value, or the switch in the fetch
#                              or push stage, is a usage error (ALERT, exit 2)
#   DASHBOARD_GH               the absolute path of gh (default: gh on PATH)   } fetch and push only
#   GH_TOKEN                   the credential; needed without --dry-run        }
#   DASHBOARD_NOW              tests only, with --dry-run: the clock, as an ISO time
#   DASHBOARD_TEST_ORIGIN      tests only: the origin a real run accepts instead of GitHub (#557); refused when
#                              INVOCATION_ID is set, as it is in every systemd unit
#   DASHBOARD_TEST_PROC        tests only: the folder the export's process check reads instead of /proc; with
#                              INVOCATION_ID set the check fails closed

# Everything runs inside functions, and bash has read the whole file when the last line calls main: the fetch stage
# may replace this file on disk. Every step checks its own result (no set -e), so each failure gives exactly one ALERT
# line. The stage functions use main's settings and helpers.
main() {
    set -uo pipefail
    local repo='gitchrisqueen/trading-app'
    local max_age_s=$((13 * 3600)) stage='' dry=0
    if [ "$#" -ge 2 ] && [ "$1" = '--stage' ]; then
        stage="$2"
        shift 2
    fi
    case "$stage" in fetch | 'export' | push) ;; *) stage='' ;; esac
    if [ -z "$stage" ] || [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != '--dry-run' ]; }; then
        echo 'usage: scripts/dashboard/publish.sh --stage fetch|export|push [--dry-run]' >&2
        return 2
    fi
    [ "$#" -eq 1 ] && dry=1
    local again="then run scripts/dashboard/publish.sh --stage $stage --dry-run"

    local root
    root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)" || return 2
    # Git takes no setting from the environment, the user or the system; runs no hook or fsmonitor program; never
    # prompts and follows no redirect. g never sees the credential; gt, which does, runs only the push.
    unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES \
        GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_SYSTEM GIT_EXEC_PATH GIT_TEMPLATE_DIR \
        GIT_ASKPASS SSH_ASKPASS GIT_SSH GIT_SSH_COMMAND GIT_PROXY_COMMAND GIT_ALLOW_PROTOCOL GIT_SSL_NO_VERIFY \
        GIT_SSL_CAINFO GIT_SSL_CAPATH GIT_CURL_VERBOSE GIT_TRACE GIT_TRACE2 GIT_TRACE2_EVENT GIT_TRACE2_PERF \
        GIT_TRACE_CURL GIT_TRACE_PACKET GIT_TRACE_PACK_ACCESS GIT_TRACE_SETUP GIT_TRACE_REDACT GIT_REDIRECT_STDERR \
        GIT_NAMESPACE GIT_REPLACE_REF_BASE GIT_NO_REPLACE_OBJECTS GIT_EXTERNAL_DIFF GIT_PAGER GIT_EDITOR
    g() { env -u GH_TOKEN -u GITHUB_TOKEN GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
        git -C "$root" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c http.followRedirects=false "$@"; }
    gt() { GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
        git -C "$root" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c http.followRedirects=false "$@"; }
    local gh_bin="${DASHBOARD_GH:-gh}"
    gh() { GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 command "$gh_bin" "$@"; }
    alert() { echo "ALERT dashboard | $1 | $2" >&2; }

    # True inside 07:50-08:15 UTC, by DASHBOARD_NOW (dry runs in tests) or the clock; also true (fail closed) when the
    # clock cannot be read.
    local now="${DASHBOARD_NOW:-}"
    in_window() {
        local hm
        hm="$(date -u ${now:+-d "$now"} +%H%M)" || hm=bad
        [[ "$hm" =~ ^[0-9]{4}$ ]] || return 0
        hm=$((10#$hm))
        [ "$hm" -ge 750 ] && [ "$hm" -le 815 ]
    }
    [ "$dry" -eq 1 ] || [ -z "$now" ] ||
        { alert 'DASHBOARD_NOW is set outside --dry-run' 'remove it from the environment'; return 1; }
    # The window comes first, on the path every stage and both modes share.
    in_window && { alert 'inside the 07:50-08:15 UTC decision window (or no clock), nothing run' \
        'run it after 08:15 UTC; the timer runs at 08:35 and 20:35 UTC'; return 1; }

    # The acknowledged-risk switch (ruling 297) is the export stage's alone: fetch and push hold the credential.
    local isolation="${DASHBOARD_EXPORT_ISOLATION:-}"
    if [ -n "$isolation" ]; then
        [ "$stage" = 'export' ] || { alert "DASHBOARD_EXPORT_ISOLATION is set in the $stage stage, nothing run" \
            "set it only in the export unit's own EnvironmentFile, $again"; return 2; }
        local accepted='not-in-force-accepted-ruling-297'
        if [ "$isolation" != "$accepted" ]; then
            alert 'DASHBOARD_EXPORT_ISOLATION is not the value ruling 297 names, nothing run' \
                "set it to $accepted in the export unit's own EnvironmentFile, or remove it, $again"
            return 2
        fi
    fi

    # Configuration.
    local commit="${DASHBOARD_REVIEWED_COMMIT:-}" state="${DASHBOARD_STATE_DIR:-}" node="${DASHBOARD_NODE:-node}" v
    [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { alert 'DASHBOARD_REVIEWED_COMMIT is not a 40-hex commit' \
        "set it in the EnvironmentFile, $again"; return 1; }
    local need='DASHBOARD_STATE_DIR'
    [ "$stage" != 'export' ] ||
        need="$need DASHBOARD_PAPER_LEDGER DASHBOARD_WATCH_STATUS DASHBOARD_TESTNET_LOG DASHBOARD_DENYLIST"
    for v in $need; do
        [ -n "${!v:-}" ] || { alert "$v is not set" "set it in the EnvironmentFile, $again"; return 1; }
    done
    [[ "$state" == /* ]] || { alert 'DASHBOARD_STATE_DIR is not an absolute path' \
        "set it in the EnvironmentFile, $again"; return 1; }
    local in="$state/in" out="$state/out"

    # The checkout's .git/config may hold only what a plain clone writes: no filter, include, URL rewrite,
    # credential, proxy or program setting, which a git call made where the credential is would obey.
    config_ok() {
        local keys k
        keys="$(g config --local --name-only --list)" ||
            { alert "the checkout's .git/config could not be read" 'clone the repository afresh'; return 1; }
        for k in $keys; do
            case "$k" in
                core.repositoryformatversion | core.filemode | core.bare | core.logallrefupdates | core.ignorecase) ;;
                core.precomposeunicode | core.symlinks | remote.origin.url | remote.origin.fetch) ;;
                branch.*.remote | branch.*.merge) ;;
                *) alert "the checkout's .git/config holds a key outside the allowlist, nothing run" \
                    'clone the repository afresh'; return 1 ;;
            esac
        done
    }
    # A plain clone with an allowed .git/config, no modified or untracked file, and (fetch: in a real run) origin.
    clone_ok() {
        [ -d "$root/.git" ] || { alert 'the checkout is not a plain clone' 'clone the repository afresh'; return 1; }
        config_ok || return 1
        local dirty
        dirty="$(g status --porcelain)" || { alert 'git status failed' "check the checkout, $again"; return 1; }
        [ -z "$dirty" ] || { alert 'the checkout has a modified or untracked file' "clean it, $again"; return 1; }
        [ "$dry" -eq 0 ] || return 0
        [ -n "${GH_TOKEN:-}" ] || { alert 'GH_TOKEN is not set' "check the unit's token source, $again"; return 1; }
        local want="https://github.com/$repo" url
        if [ -n "${DASHBOARD_TEST_ORIGIN:-}" ]; then
            [ -z "${INVOCATION_ID:-}" ] || { alert 'DASHBOARD_TEST_ORIGIN is set in a systemd unit, nothing run' \
                'remove it from the EnvironmentFile'; return 1; }
            want="$DASHBOARD_TEST_ORIGIN"
        fi
        url="$(g remote get-url origin)" || url=''
        [ "$url" = "$want" ] || [ "$url" = "$want.git" ] ||
            { alert "origin is not $want" 'clone the repository afresh'; return 1; }
        [ "$(g remote get-url --push origin)" = "$url" ] ||
            { alert 'origin has a separate push URL' 'clone the repository afresh'; return 1; }
    }
    # The checkout is at the reviewed commit, and in/fetched names it: this run's fetch stage ran. HEAD is read as a
    # file, not with git, so the export stage also works when another account owns the clone (git refuses to open a
    # repository owned by someone else, and the export stage runs no git at all).
    fetched_ok() {
        local head='' mark=''
        [ -f "$root/.git/HEAD" ] && read -r head < "$root/.git/HEAD"
        [ -f "$in/fetched" ] && read -r mark < "$in/fetched"
        if [ "$head" != "$commit" ] || [ "$mark" != "$commit" ]; then
            alert 'the checkout or in/fetched is not at DASHBOARD_REVIEWED_COMMIT, nothing run' \
                "run the fetch stage, $again"
            return 1
        fi
    }

    case "$stage" in
        fetch) stage_fetch ;;
        export) stage_export ;;
        push) stage_push ;;
    esac
}

# Stage 1, with the credential: the reviewed commit and the #418 body. No node runs here.
stage_fetch() {
    # Nothing from an earlier run survives into this one, whatever happens next.
    mkdir -p -m 700 -- "$in" "$out" && find "$in" "$out" -mindepth 1 -delete ||
        { alert 'in/ and out/ could not be emptied' "check DASHBOARD_STATE_DIR, $again"; return 1; }
    clone_ok || return 1
    g fetch --quiet --no-tags --prune origin || { alert 'git fetch failed' "check the network, $again"; return 1; }
    g merge-base --is-ancestor "$commit" refs/remotes/origin/master 2>/dev/null ||
        { alert 'DASHBOARD_REVIEWED_COMMIT is not on origin/master' 'set a merged, reviewed commit'; return 1; }
    g checkout --quiet --detach "$commit" || { alert 'git checkout failed' "check the checkout, $again"; return 1; }
    printf '%s\n' "$commit" > "$in/fetched" || { alert 'in/fetched could not be written' "check in/, $again"
        return 1; }
    if ! gh issue view 418 -R "$repo" --json body > "$in/issue418.json"; then
        rm -f -- "$in/issue418.json"
        echo 'dashboard: the #418 body was not fetched; the futures card says so' >&2
    fi
    echo "dashboard: fetched, the checkout is at $commit" >&2
}

# Stage 2, without the credential or the network: the export and its source check. The only stage that runs node.
stage_export() {
    local candidate="$out/candidate.json" rc=0
    rm -f -- "$out/dashboard.json" "$candidate" ||
        { alert 'out/ could not be cleared' "check DASHBOARD_STATE_DIR, $again"; return 1; }
    # No token, whatever the switch says: GH_TOKEN, GITHUB_TOKEN, or any exported variable whose name holds TOKEN in
    # any case. Names only are listed; no value is printed.
    [ -z "${GH_TOKEN:-}${GITHUB_TOKEN:-}" ] || { alert 'a GitHub token is set in the export stage, nothing run' \
        'remove the token source from the export unit'; return 1; }
    local names name
    names="$(compgen -e)" || { alert 'the environment could not be listed, nothing run' "check bash, $again"
        return 1; }
    for name in $names; do
        [[ "${name^^}" != *TOKEN* ]] || [ -z "${!name:-}" ] || { alert "$name is set in the export stage, nothing run" \
            "remove it from the export unit's environment, $again"; return 1; }
    done
    # True when this process can read the environment or the root of another process. It runs in this shell, with
    # no child, so every other numeric entry is another process.
    reaches_others() {
        local procfs=/proc p
        if [ -n "${DASHBOARD_TEST_PROC:-}" ]; then
            [ -z "${INVOCATION_ID:-}" ] || return 0
            procfs="$DASHBOARD_TEST_PROC"
        fi
        for p in "$procfs"/[0-9]*; do
            [ "${p##*/}" != "$BASHPID" ] || continue
            { [ -r "$p/environ" ] || [ -r "$p/root" ]; } && return 0
        done
        return 1
    }
    if [ "$dry" -eq 0 ] && { [ -w "$root" ] || [ -w "$root/.git" ] || [ -w "$in" ] ||
        [ -e "${HOME:-/}/.config" ] || reaches_others; }; then
        # Ruling 297's switch skips only this refusal; main has checked its value.
        if [ -z "$isolation" ]; then
            local why="the export can write the checkout or in/, or reach its user's other files and processes"
            alert "$why, nothing run" \
                'it is isolated from the bus and network only: run it under its own account as site/README.md says'
            return 1
        fi
    fi
    [ -d "$root/.git" ] || { alert 'the checkout is not a plain clone' 'clone the repository afresh'; return 1; }
    fetched_ok || return 1
    # WARN, not ALERT: the run goes on, and a line that starts with ALERT means a failed run that published nothing.
    if [ -n "$isolation" ]; then
        printf '%s %s\n' 'WARN dashboard | export isolation is not in force (ruling 297): it runs with its' \
            "user's files and processes visible" >&2
    fi
    (cd "$root" && env -u GH_TOKEN -u GITHUB_TOKEN "$node" scripts/dashboard/export.js \
        --paper-ledger "$DASHBOARD_PAPER_LEDGER" --watch-status "$DASHBOARD_WATCH_STATUS" \
        --testnet-log "$DASHBOARD_TESTNET_LOG" --issue418-json "$in/issue418.json" \
        --denylist "$DASHBOARD_DENYLIST" --out "$candidate" ${now:+--now "$now"}) || rc=$?
    [ "$rc" -eq 0 ] || { rm -f -- "$candidate"; alert "export refused (exit $rc), nothing published" \
        "read the dashboard export line above, fix the input or the denylist, $again"; return 1; }
    [ ! -L "$out" ] && [ ! -L "$candidate" ] && [ -f "$candidate" ] || { rm -f -- "$candidate"
        alert 'the export wrote a symlink or not a regular file, nothing published' "check out/, $again"; return 1; }

    # For the dashboard.json on standard input, one line: the seconds since generated_at ("bad" when it has none),
    # then "ok" or the stale sources (the header's source check).
    check_of() {
        env -u GH_TOKEN -u GITHUB_TOKEN "$node" -e '
            let d = {};
            try { d = JSON.parse(require("fs").readFileSync(0, "utf8")) || {}; } catch (e) {}
            const now = process.argv[1] ? Date.parse(process.argv[1]) : Date.now();
            const age = (s) => (now - Date.parse(s)) / 1000;
            const gen = Math.floor(age(d.generated_at));
            const stale = [];
            // Only a running paper test needs live sources: waiting, ended and stopped tests leave them idle.
            const paper = (Array.isArray(d.tests) ? d.tests : []).find((t) => t && t.id === "carry-paper");
            if (!paper) stale.push("the carry paper card is missing");
            const watched = ((d.carry_paper || {}).watcher || {}).checked_at;
            if (paper && paper.status === "running") {
                if (!watched) {
                    stale.push("the carry watcher status is unread");
                } else if (!(age(watched) <= 3 * 3600)) {
                    stale.push("the carry watcher status is older than 3 hours");
                }
                if (!(paper.last_update && age(paper.last_update) <= 26 * 3600)) {
                    stale.push("the carry paper ledger has no record in 26 hours");
                }
            }
            console.log(`${Number.isFinite(gen) ? gen : "bad"} ${stale.join("; ") || "ok"}`);' "$now"
    }
    local age checked
    checked="$(check_of < "$candidate")"
    age="${checked%% *}"
    if ! [[ "$age" =~ ^-?[0-9]+$ ]] || [ "$age" -gt "$max_age_s" ]; then
        rm -f -- "$candidate"
        alert "the export's generated_at is older than 13 hours ($age s), nothing published" "check the clock, $again"
        return 1
    fi
    if [ "${checked#* }" != ok ]; then
        rm -f -- "$candidate"
        alert "${checked#* }, nothing published" "check that the carry runner and its watcher are running, $again"
        return 1
    fi
    mv -f -- "$candidate" "$out/dashboard.json" ||
        { alert 'out/dashboard.json could not be written' "check out/, $again"; return 1; }
    echo "dashboard: exported out/dashboard.json, $age s old" >&2
}

# Stage 3, with the credential: one file, no parent, to dashboard-data only. No node runs here; git checks the result.
stage_push() {
    clone_ok || return 1
    fetched_ok || return 1
    [ ! -L "$out" ] && [ ! -L "$out/dashboard.json" ] && [ -f "$out/dashboard.json" ] &&
        [ "$out/dashboard.json" -nt "$in/fetched" ] ||
        { alert "out/dashboard.json is missing or older than this run's fetch, nothing pushed" \
            "run the fetch and export stages, $again"; return 1; }
    [ -n "$(find "$in/fetched" -mmin -60)" ] ||
        { alert "this run's fetch is more than an hour old, nothing pushed" "run the fetch and export stages, $again"
            return 1; }

    # Built with plumbing, so the checkout's files and index stay untouched.
    local blob tree data lease who='dashboard-publish' mail='dashboard-publish@users.noreply.github.com'
    blob="$(g hash-object -w --no-filters -- "$out/dashboard.json")" &&
        tree="$(printf '100644 blob %s\tdashboard.json\n' "$blob" | g mktree)" &&
        data="$(GIT_AUTHOR_NAME="$who" GIT_AUTHOR_EMAIL="$mail" GIT_COMMITTER_NAME="$who" \
            GIT_COMMITTER_EMAIL="$mail" g commit-tree "$tree" -m "dashboard data from $commit")" &&
        g update-ref refs/heads/dashboard-data "$data" ||
        { alert 'the data commit could not be built' "check the checkout, $again"; return 1; }
    lease="$(g rev-parse --quiet --verify refs/remotes/origin/dashboard-data)"

    local published=refs/heads/dashboard-data
    if [ "$dry" -eq 0 ]; then
        # The token reaches git only through this helper's environment, never its command line.
        # shellcheck disable=SC2016
        gt -c credential.helper= \
            -c 'credential.helper=!f() { echo username=x-access-token; echo "password=${GH_TOKEN}"; }; f' \
            push --quiet --force-with-lease="refs/heads/dashboard-data:$lease" origin \
            "$data:refs/heads/dashboard-data" ||
            { alert 'the push failed; the old data stays live' "check the token and the branch, $again"; return 1; }
        g fetch --quiet --no-tags origin dashboard-data ||
            { alert 'the data is pushed, but git fetch of dashboard-data failed' "check the network, $again"
                return 1; }
        published=FETCH_HEAD
    fi
    [ "$(g ls-tree --name-only "$published")" = 'dashboard.json' ] ||
        { alert 'dashboard-data holds more than dashboard.json' 'overwrite it with a fresh run'; return 1; }
    [ "$(g rev-parse --verify --quiet "$published:dashboard.json")" = "$blob" ] ||
        { alert 'dashboard-data does not hold the dashboard.json just built' 'overwrite it with a fresh run'
            return 1; }
    if [ "$dry" -eq 1 ]; then
        echo "dashboard: dry run, dashboard-data built locally at $data (one file, no parent); nothing pushed;" \
            "the push would lease dashboard-data at ${lease:-absent}" >&2
        return 0
    fi
    # The Pages run: started, found by id and waited for. A deploy can fail once just after its upload (an API lag);
    # a rerun of that run then finds two artifacts and fails again, so a failed, cancelled or unfinished run gets one
    # fresh dispatch, never a rerun, and a second failure stops with an ALERT. Run ids only grow: a run is this
    # dispatch's only when its id is above the newest one listed just before it, so an older run is never taken.
    # Each wait polls every 15 s, at most 40 times (10 minutes); both waits fit the unit's TimeoutStartSec.
    pages_ids() {
        local list id_re='"databaseId":([0-9]{1,19})'
        list="$(gh run list -R "$repo" --workflow pages.yml --event workflow_dispatch --branch master \
            --json databaseId,createdAt)" || return 1
        [[ "$list" == '['* ]] || return 1
        while [[ "$list" =~ $id_re ]]; do
            echo "${BASH_REMATCH[1]}"
            list="${list/"${BASH_REMATCH[0]}"/}"
        done
    }
    # Starts one run and waits for it. Prints its id ("none" when it was not started or not found) and succeeds only
    # when it concluded success.
    pages_once() {
        local base=0 ids id run='' view i
        local done_re='"status":"completed"' ok_re='"conclusion":"success"'
        ids="$(pages_ids)" || { echo none; return 1; }
        for id in $ids; do [ "$id" -le "$base" ] || base="$id"; done
        gh workflow run pages.yml -R "$repo" --ref master > /dev/null || { echo none; return 1; }
        for ((i = 0; i < 40; i++)); do
            sleep 15
            if [ -z "$run" ]; then
                ids="$(pages_ids)" || continue
                for id in $ids; do
                    [ "$id" -gt "$base" ] && { [ -z "$run" ] || [ "$id" -lt "$run" ]; } && run="$id"
                done
                [ -n "$run" ] || continue
            fi
            view="$(gh run view "$run" -R "$repo" --json status,conclusion)" || continue
            [[ "$view" =~ $done_re ]] || continue
            echo "$run"
            [[ "$view" =~ $ok_re ]]
            return
        done
        echo "${run:-none}"
        return 1
    }
    local first second
    if first="$(pages_once)"; then
        echo "dashboard: Pages run $first deployed" >&2
    else
        echo "dashboard: Pages run $first did not deploy; starting one fresh run" >&2
        if second="$(pages_once)"; then
            echo "dashboard: Pages run $second deployed" >&2
        else
            local why="the Pages deploy failed twice (runs $first, $second)"
            alert "$why, the data branch is pushed but the site may be stale" \
                'read both runs in Actions, Pages, then start one by hand: Run workflow on master'
            return 1
        fi
    fi
    echo "dashboard: published dashboard.json (blob $blob) on dashboard-data at $data" >&2
}

main "$@"; exit $?
