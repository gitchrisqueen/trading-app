/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The plain-English labels the public dashboard shows for the #418 checklist (issue #531). Each label is keyed by the
 * lead of its checklist line: the line with backticks and bold marks removed and spaces collapsed, cut at its first
 * `:` or its first ` (`, whichever comes first, and trimmed. A note appended after the lead (for example
 * `(#572, PR #576 merged 08408e1)` when a step is ticked) keeps the label; an edited lead does not. No two #418 lines
 * may share a lead (the unit test checks the committed snapshot, and the label check below reports any pair). A line
 * is never shown as written: a known lead shows its label, and any other line shows `New step (label pending)`, so
 * no result, figure or issue number typed into the issue reaches the page. Labels hold no digit and no result word,
 * and nothing derived from licensed market data. When the owner adds a step or edits a lead, add its label here by
 * pull request; `scripts/dashboard/t28-labels-check.js` lists the lines that have none (docs/dashboard.md).
 */

'use strict';

const PENDING_LABEL = 'New step (label pending)';

/** [line lead, label] pairs, in the order of the #418 checklist. */
const T28_LABELS = Object.freeze([
    ['#419 T28a', 'Write down the strategy rules'],
    ['#420 T28b', 'Write the test plan before reading new data'],
    ['#421 T28c', 'Score each setup with the odds enhancers'],
    ['#422 T28d', 'Add the confirmation entry and stacked zones'],
    ['#423 T28e', 'Fetch and convert the futures data, with a read guard'],
    ['#424 T28f', 'Model the futures trading day, opening gaps and rolls'],
    ['#442 futures read guard wired into every futures read path', 'Guard every path that reads the futures data'],
    ['#443 futures read guard', 'Log every read of the futures data'],
    ['#437 CME fetch script', 'Make the data download resumable, with a spending cap'],
    ['#445 ota follow-ups, including the run config carrying the ota* keys',
        'Finish the strategy follow-ups and carry its settings'],
    ['#458 futures run path', 'Run backtests on continuous futures series'],
    ['#456 setup detection uses a reconciled calendar', 'Find setups with a checked trading calendar'],
    ['#457 late-open cap and STRONGUP/STRONGDOWN in the gap fade', 'Settle the late-open and strong-trend rules'],
    ['#465 trade-date daily points from the futures run path', 'Mark each day by its trade date'],
    ['#466 random-entry baselines for linear contracts', 'Add random-entry comparisons for futures'],
    ['#467 same USD starting equity in every cell', 'Give every test cell the same starting money'],
    ['#473 doubled-cost run for futures', 'Rerun the test with doubled trading costs'],
    ['#493 futures random-entry baseline', 'Check the random-entry comparison and whole-contract sizing'],
    ['#469 trades across a roll', 'Handle trades that cross a contract roll'],
    ['#475 / #478 / #483 / #484 converter fixes found on real data', 'Fix data conversion issues found on real data'],
    ['#521 every futures order price rounded to the root tick before the broker; one pin per order type per root; ' +
            'a synthetic slice with 0 OFF_GRID',
        'Round every order price to the exchange\'s price step'],
    ['Replay-cost fix', 'Speed up the replay'],
    ['Re-timed rehearsal within the 24 h cap', 'Time the full test run'],
    ['maxMissingMinutes per root from research-window counts', 'Set how much missing data each market may have'],
    ['#524', 'Tie any rerun to the first attempt\'s record'],
    ['#541', 'Seal the start of each record so it cannot be edited unseen'],
    ['#537', 'Record the software version and refuse any other'],
    ['#197', 'Fix a stop that booked a price gap wrongly'],
    ['#463', 'Confirm a rare stop case cannot happen'],
    ['#431 for CME', 'Check the price gaps at contract rolls'],
    ['#547', 'Compare roll gaps with official settlement prices'],
    ['#555', 'Use official settlement prices at rolls'],
    ['Databento licence', 'Remove licensed-data values from public files'],
    ['#440 futures scoring per cell, per instrument and pooled, and the six configs',
        'Score each market and all markets together'],
    ['#459 futures access log --against <ref> check', 'Check the data-read log against the code'],
    ['#441 futures holdout command with a committed record of the one read',
        'Build the one-time read of the unseen data'],
    ['Real CME fetch after #437', 'Download the final futures data'],
    ['#560', 'Pick the right gold contract at the start'],
    ['Private records store', 'Keep data-based records private, with public fingerprints'],
    ['Synthetic CME set that trades, to time the six-cell score plus the holdout against the 3 h rule',
        'Time the scoring on made-up data that trades'],
    ['CME calendar', 'Source every market closing time'],
    ['#580', 'Back up the private records after every change'],
    ['Amendment PR to docs/go-no-go/preregistration-futures.md', 'Write every rule change into the test plan'],
    ['Guard tests must not depend on the committed pre-registration having no freeze block',
        'Keep the guard tests independent of the freeze'],
    ['#420 freeze PR', 'Lock the test plan'],
    ['#529', 'Make the final check recompute the scores'],
    ['Run stopped at the first cell on an engine error', 'Fix the engine error that stopped the run'],
    ['#425 T28g', 'Run the test and report'],
]);

const LABELS = new Map(T28_LABELS);

/** A checklist line in plain form: backticks and bold marks removed, spaces collapsed. */
const plainLine = (text) => String(text).replace(/`|\*\*/g, '').replace(/\s+/g, ' ').trim();

/** The `- [ ]` and `- [x]` lines of an issue body, as `{text, done}`. */
const checklistLines = (body) => String(body).split('\n').map((l) => /^\s*- \[([ xX])\] (.+)$/.exec(l))
    .filter(Boolean).map((m) => ({text: plainLine(m[2]), done: m[1] !== ' '}));

/** The lead a checklist line is keyed by: its plain text up to its first `:` or ` (`, trimmed. */
const labelKey = (text) => plainLine(text).split(/:| \(/)[0].trim();

/** The label of a checklist line, or `PENDING_LABEL` when its lead has none. */
const labelOf = (text) => LABELS.get(labelKey(text)) || PENDING_LABEL;

module.exports = {T28_LABELS, PENDING_LABEL, plainLine, labelKey, checklistLines, labelOf};
