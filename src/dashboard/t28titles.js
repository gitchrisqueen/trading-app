/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The plain-English labels the public dashboard shows for the #418 checklist (issue #531). Each label is keyed by the
 * exact text of one checklist line, with backticks and bold marks removed and spaces collapsed, as the line read on
 * 2026-12-08. A line is never shown as written: a known line shows its label, and any other line (new, or edited
 * since) shows `New step (label pending)`, so no result, figure or issue number typed into the issue reaches the page.
 * Labels hold no digit and no result word, and nothing derived from licensed market data. When the owner adds or
 * edits a step, add its label here by pull request; `scripts/dashboard/t28-labels-check.js` lists the lines that
 * have none (docs/dashboard.md).
 */

'use strict';

const PENDING_LABEL = 'New step (label pending)';

/** [line text, label] pairs, in the order of the #418 checklist. */
const T28_LABELS = Object.freeze([
    ['#419 T28a: OTA Core Strategy rules spec, mapped to the engine (docs) (closed, completed)',
        'Write down the strategy rules'],
    ['#420 T28b: pre-registration of the futures test (docs; must merge before any data after the boundary is read) ' +
            '(pre-registration PR #448 merged 33b4a62; the freeze is its own item below)',
        'Write the test plan before reading new data'],
    ['#421 T28c: six-enhancer scorer and score-to-entry rule, as a new score mode (engine) (closed, completed)',
        'Score each setup with the odds enhancers'],
    ['#422 T28d: confirmation entry and stacked-zone selection (engine) (closed, completed)',
        'Add the confirmation entry and stacked zones'],
    ['#423 T28e: CME futures data: fetch, convert, manifest, and a read guard at the boundary (harness) (closed, ' +
            'completed)',
        'Fetch and convert the futures data, with a read guard'],
    ['#424 T28f: futures session model in the backtest: trade date, RTH, opening gap and first-hour setups, ' +
            'per-contract fills and rolls (harness) (closed, completed)',
        'Model the futures trading day, opening gaps and rolls'],
    ['#442 futures read guard wired into every futures read path (hard prerequisite of the #420 freeze PR) (closed, ' +
            'completed)',
        'Guard every path that reads the futures data'],
    ['#443 futures read guard: access log, docPath, UTC bounds (prerequisite of the #420 freeze PR) (closed, ' +
            'completed)',
        'Log every read of the futures data'],
    ['#437 CME fetch script: resume, cumulative spend cap, batch jobs (prerequisite of the real fetch) (closed, ' +
            'completed)',
        'Make the data download resumable, with a spending cap'],
    ['#445 ota follow-ups, including the run config carrying the ota* keys (also covers #439) (closed, completed)',
        'Finish the strategy follow-ups and carry its settings'],
    ['#458 futures run path: run and walk-forward on CME continuous series (needed by #440 part 2 and #441) ' +
            '(closed, completed)',
        'Run backtests on continuous futures series'],
    ['#456 setup detection uses a reconciled calendar (before real ES/NQ data is run) (closed, completed)',
        'Find setups with a checked trading calendar'],
    ['#457 late-open cap and STRONGUP/STRONGDOWN in the gap fade (decide before the freeze) (closed, completed)',
        'Settle the late-open and strong-trend rules'],
    ['#465 trade-date daily points from the futures run path (after #458) (closed, completed)',
        'Mark each day by its trade date'],
    ['#466 random-entry baselines for linear contracts (after #458) (closed, completed)',
        'Add random-entry comparisons for futures'],
    ['#467 same USD starting equity in every cell (with #440 part 2 and #458) (closed, completed)',
        'Give every test cell the same starting money'],
    ['#473 doubled-cost run for futures (closed, completed)',
        'Rerun the test with doubled trading costs'],
    ['#493 futures random-entry baseline: differential test and whole-contract sizing (it can change A7 and B3) ' +
            '(closed, completed)',
        'Check the random-entry comparison and whole-contract sizing'],
    ['#469 trades across a roll (BTC dated and futures) (closed, completed)',
        'Handle trades that cross a contract roll'],
    ['#475 / #478 / #483 / #484 converter fixes found on real data (symbology cross-check) (all four closed, ' +
            'completed; also #498)',
        'Fix data conversion issues found on real data'],
    ['#521 every futures order price rounded to the root tick before the broker; one pin per order type per root; a ' +
            'synthetic slice with 0 OFF_GRID (freeze prerequisite) (closed, completed)',
        'Round every order price to the exchange\'s price step'],
    ['Replay-cost fix: superlinear replay growth (#514, PR #526 merged; results unchanged)',
        'Speed up the replay'],
    ['Re-timed rehearsal within the 24 h cap (#528, PR #567 merged a93ee82; synthetic ES hourly walk-forward 3:17:58)',
        'Time the full test run'],
    ['maxMissingMinutes per root from research-window counts (freeze prerequisite) (#513 closed, completed; ' +
            'residual #522 on the GC count window is open)',
        'Set how much missing data each market may have'],
    ['#524: the re-run cause line pins the first attempt\'s holdout record hash (freeze prerequisite, single frozen ' +
            'commit) (PR #540, merged bb65b6e)',
        'Tie any rerun to the first attempt\'s record'],
    ['#541: record the start of emission in the hash chain, so a file edit before the cause line cannot unlock the ' +
            're-run (residual of #524, reviewer L; freeze prerequisite) (PR #550, merged 81124c5; forger-only ' +
            'residuals in #551, post-freeze)',
        'Seal the start of each record so it cannot be edited unseen'],
    ['#537: score provenance records the Node version; the holdout gate refuses another (PR #538 merged 7be8487; ' +
            'freeze prerequisite)',
        'Record the software version and refuse any other'],
    ['#197: same-bar stop after a far entry fill books the gap as profit. Reproduce on master, decide whether the ' +
            'fsd- configs can reach it, and fix it before the freeze if they can (coordinator triage, ' +
            '2026-12-08) (reachable; PR #548, merged 4e94440; carry §5.1 reproduced)',
        'Fix a stop that booked a price gap wrongly'],
    ['#463: not reachable on master 77a8275, so it is not a freeze prerequisite ' +
            '(https://github.com/gitchrisqueen/trading-app/issues/463#issuecomment-7522786298). Defence-in-depth ' +
            'note kept; relabelled agent-blocked.',
        'Confirm a rare stop case cannot happen'],
    ['#431 for CME: roll gaps rest on one reference minute. Report the per-roll gaps and reference volumes on ' +
            'research-window data before the freeze (#539, PR #542, merged b896b92)',
        'Check the price gaps at contract rolls'],
    ['#547: roll gap vs final settlement spread, report (PR #552 merged a7301f3); result kept privately (Databento ' +
            'licence)',
        'Compare roll gaps with official settlement prices'],
    ['#555: CME roll reference becomes the settlement price at a fixed publication time on the decision date, ' +
            'minute-rule fallback counted (coordinator ruling on #547; freeze prerequisite) (PR #556 merged ' +
            'ef5a6ea)',
        'Use official settlement prices at rolls'],
    ['Databento licence: remove per-roll and per-bar values derived from Databento prices from master docs ' +
            '(coordinator, 2026-12-08; counts and pass/fail only until Databento answers in writing) (#558, PR ' +
            '#559 merged 986966e; PR bodies 542 and 552 edited under ruling 292)',
        'Remove licensed-data values from public files'],
    ['#440 futures scoring per cell, per instrument and pooled, and the six configs (prerequisite of the freeze: ' +
            'the freeze hashes the configs) (closed, completed)',
        'Score each market and all markets together'],
    ['#459 futures access log --against <ref> check (with or after #441; before the holdout read) (closed, completed)',
        'Check the data-read log against the code'],
    ['#441 futures holdout command with a committed record of the one read (closed, completed)',
        'Build the one-time read of the unseen data'],
    ['Real CME fetch after #437 (prerequisite of the freeze: the freeze records the dataset manifest sha256) (done ' +
            '2026-12-08: final dataset, top-level manifest sha256 0d1d18c9…ec98)',
        'Download the final futures data'],
    ['#560: GC start rule skips an expiring volume leader (at least 5 trade dates before first notice); ' +
            'research-window count of the 24 GC starts that trigger it (coordinator ruling; freeze prerequisite)',
        'Pick the right gold contract at the start'],
    ['Private records store: every data-derived T28 record lives outside the public repo; the public repo commits ' +
            'only their sha256 hashes; the gate and the holdout command read --records-dir (rulings 292, 293; ' +
            'freeze prerequisite)',
        'Keep data-based records private, with public fingerprints'],
    ['Synthetic CME set that trades, to time the six-cell score plus the holdout against the 3 h rule (freeze ' +
            'prerequisite)',
        'Time the scoring on made-up data that trades'],
    ['CME calendar: close times cite CME notices; unsourced entries move to a private calendar overlay, checked by ' +
            'hash (coordinator ruling under 269 and 293; freeze prerequisite)',
        'Source every market closing time'],
    ['Amendment PR to docs/go-no-go/preregistration-futures.md: every ruled change since PR #448, cited (before the ' +
            'freeze PR)',
        'Write every rule change into the test plan'],
    ['#420 freeze PR (after everything above)',
        'Lock the test plan'],
    ['#529: the gate recomputes pooled, A8 and trial_code from the ledger at HEAD and refuses on any difference. ' +
            'This is a freeze prerequisite (coordinator, 2026-12-08): the holdout runs on the one frozen commit, ' +
            'with no second commit and no pre-registration change. (closed, completed)',
        'Make the final check recompute the scores'],
    ['#425 T28g: run the one pre-registered test and write the results report (after a to f)',
        'Run the test and report'],
]);

const LABELS = new Map(T28_LABELS);

/** A checklist line as it is keyed: backticks and bold marks removed, spaces collapsed. */
const plainLine = (text) => String(text).replace(/`|\*\*/g, '').replace(/\s+/g, ' ').trim();

/** The `- [ ]` and `- [x]` lines of an issue body, as `{text, done}`. */
const checklistLines = (body) => String(body).split('\n').map((l) => /^\s*- \[([ xX])\] (.+)$/.exec(l))
    .filter(Boolean).map((m) => ({text: plainLine(m[2]), done: m[1] !== ' '}));

/** The label of a checklist line, or `PENDING_LABEL` when it has none. */
const labelOf = (text) => LABELS.get(plainLine(text)) || PENDING_LABEL;

module.exports = {T28_LABELS, PENDING_LABEL, plainLine, checklistLines, labelOf};
