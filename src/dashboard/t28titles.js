/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The #418 checklist titles the public dashboard may show (issue #531). Copied from the issue body on 2026-12-08,
 * before any T28 result existed, with backticks and bold marks removed. A checklist line is shown only when its text
 * equals one of these; any other line shows only its issue numbers, or `(withheld)`, so no result typed into the issue
 * can reach the page. Add a title here, by pull request, when the owner adds a step to #418.
 */

'use strict';

const T28_TITLES = Object.freeze([
    '#419 T28a: OTA Core Strategy rules spec, mapped to the engine (docs)',
    '#420 T28b: pre-registration of the futures test (docs; must merge before any data after the boundary is read)',
    '#421 T28c: six-enhancer scorer and score-to-entry rule, as a new score mode (engine)',
    '#422 T28d: confirmation entry and stacked-zone selection (engine)',
    '#423 T28e: CME futures data: fetch, convert, manifest, and a read guard at the boundary (harness)',
    '#424 T28f: futures session model in the backtest: trade date, RTH, opening gap and first-hour ' +
        'setups, per-contract fills and rolls (harness)',
    '#442 futures read guard wired into every futures read path (hard prerequisite of the #420 freeze PR)',
    '#443 futures read guard: access log, docPath, UTC bounds (prerequisite of the #420 freeze PR)',
    '#437 CME fetch script: resume, cumulative spend cap, batch jobs (prerequisite of the real fetch)',
    '#445 ota follow-ups, including the run config carrying the ota* keys (also covers #439)',
    '#458 futures run path: run and walk-forward on CME continuous series (needed by #440 part 2 and #441)',
    '#456 setup detection uses a reconciled calendar (before real ES/NQ data is run)',
    '#457 late-open cap and STRONGUP/STRONGDOWN in the gap fade (decide before the freeze)',
    '#465 trade-date daily points from the futures run path (after #458)',
    '#466 random-entry baselines for linear contracts (after #458)',
    '#467 same USD starting equity in every cell (with #440 part 2 and #458)',
    '#473 doubled-cost run for futures',
    '#493 futures random-entry baseline: differential test and whole-contract sizing (it can change A7 and B3)',
    '#469 trades across a roll (BTC dated and futures)',
    '#475 / #478 / #483 / #484 converter fixes found on real data (symbology cross-check)',
    '#521 every futures order price rounded to the root tick before the broker; one pin per order type ' +
        'per root; a synthetic slice with 0 OFF_GRID (freeze prerequisite)',
    'Replay-cost fix (superlinear growth), then the re-timed rehearsal within the 24 h cap (freeze prerequisite)',
    'maxMissingMinutes per root from research-window counts (freeze prerequisite)',
    '#440 futures scoring per cell, per instrument and pooled, and the six configs (prerequisite of the ' +
        'freeze: the freeze hashes the configs)',
    '#459 futures access log --against <ref> check (with or after #441; before the holdout read)',
    '#441 futures holdout command with a committed record of the one read',
    'Real CME fetch after #437 (prerequisite of the freeze: the freeze records the dataset manifest sha256)',
    '#420 freeze PR (after everything above)',
    '#529: the gate recomputes pooled, A8 and trial_code from the ledger at HEAD and refuses on any ' +
        'difference. This is a freeze prerequisite (coordinator, 2026-12-08): the holdout runs on the one ' +
        'frozen commit, with no second commit and no pre-registration change.',
    '#425 T28g: run the one pre-registered test and write the results report (after a to f)',
]);

module.exports = {T28_TITLES};
