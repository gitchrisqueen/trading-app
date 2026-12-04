/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Walk-forward runs as the trial ledger sees them (docs/eval-stats.md, "Walk-forward trials").
 *
 * Every window of a walk-forward (docs/backtest-walkforward.md) is one ledger trial, and only its `purpose` says which
 * walk-forward, fold, role and candidate it was. This file is the one place that reads that purpose. It groups the
 * ledger rows into walk-forwards, counts what was run against what the purpose says was planned (F folds x C
 * candidates of training, up to F test windows), and rebuilds the stitched out-of-sample weekly R series from the test
 * trials alone. The purpose is written by `windowPurpose` in src/backtest/walkforward.js; a test formats it with that
 * function and parses it back here, so a change to the format fails a test.
 *
 * Pure: no clock, no file access. Backtest evaluation only.
 */
'use strict';

const WEEK_MS = 7 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
// The most folds a purpose may claim. The runner has no fold cap of its own (the folds come from the research period
// and the test length), so this is far above any real run: 1,000 monthly folds is 83 years. Ledger text is input,
// not trust (docs/eval-stats.md): a purpose claiming more is not read as a walk-forward, so a crafted count cannot
// make the grouping loop for ever.
const MAX_FOLDS = 1000;

// `walk-forward <id> config <hash12>: <F> folds x <C> candidates; fold <k>/<F> <train|test>, candidate <cNN>[; text]`
const PURPOSE_RE = new RegExp('^walk-forward ([A-Za-z0-9_-][A-Za-z0-9._-]*) config ([0-9a-f]{12}): ' +
    '(\\d{1,6}) folds x (\\d{1,6}) candidates; fold (\\d{1,6})/(\\d{1,6}) (train|test), candidate (c\\d{2,6})' +
    '(?:; ([\\s\\S]*))?$');

/**
 * Parse a ledger purpose written by the walk-forward runner. Returns null for any other purpose, for one whose
 * numbers do not hang together (a fold outside 1..F, a total that differs from F, a candidate number above C), and
 * for one that claims more than MAX_FOLDS folds or more than the runner's MAX_CANDIDATES candidates.
 * @returns {?{id, config12, folds, candidates, fold, role, candidate, note}}
 */
function parsePurpose(purpose) {
    const m = typeof purpose === 'string' ? PURPOSE_RE.exec(purpose) : null;
    if (!m) return null;
    // The runner also uses the trial ledger. Load its limit only after module initialization.
    const {MAX_CANDIDATES} = require('./walkforward');
    const folds = Number(m[3]);
    const candidates = Number(m[4]);
    const fold = Number(m[5]);
    const candidateNo = Number(m[8].slice(1));
    if (folds < 1 || candidates < 1 || folds > MAX_FOLDS || candidates > MAX_CANDIDATES || Number(m[6]) !== folds ||
        fold < 1 || fold > folds || candidateNo < 1 || candidateNo > candidates) {
        return null;
    }
    return {id: m[1], config12: m[2], folds, candidates, fold, role: m[7], candidate: m[8],
        note: m[9] === undefined ? null : m[9]};
}

/** Monday 00:00 UTC on or before `ms`: where the ledger's weekly series starts (trials.summariseReturns). */
function weekStartMs(ms) {
    const dow = (new Date(ms).getUTCDay() + 6) % 7;
    return Math.floor(ms / DAY_MS) * DAY_MS - dow * DAY_MS;
}

/** The number of weekly values the ledger keeps for a window (trials.summariseReturns). */
function weekCount(fromMs, toMs) {
    return Math.max(1, Math.ceil((toMs - weekStartMs(fromMs)) / WEEK_MS));
}

/** `ms` moved by `months` calendar months, keeping the day and the time of day (fold edges are the 1st of a month). */
function addMonths(ms, months) {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, d.getUTCDate(), d.getUTCHours(),
        d.getUTCMinutes());
}

const monthIndex = (ms) => new Date(ms).getUTCFullYear() * 12 + new Date(ms).getUTCMonth();

/**
 * Group the ledger's summary rows (`trials.summaryTable`) into walk-forwards. A walk-forward is one id with one config
 * hash in one family; rows whose purpose is not a walk-forward purpose are not walk-forward trials.
 * For each, the counts the purpose promises and what the ledger holds:
 *  - `folds` F and `candidates` C, from the purpose;
 *  - `train`: expected F x C; seen, finished, failed and abandoned;
 *  - `test`: at most F (one per fold that traded); seen, finished, failed and abandoned;
 *  - `flat_folds`: folds whose C training trials all finished and that have no test trial (nothing was selectable);
 *  - `not_finished`: every trial that failed or was abandoned, with its fold, role and candidate;
 *  - `duplicates`: windows with more than one trial (the same id and config run twice);
 *  - `status`: `complete` (every training trial finished, every test trial finished, no duplicate), `incomplete`
 *    (stopped partway, or a window failed) or `ambiguous` (duplicates).
 * The ledger cannot tell a flat last fold from a run stopped after its last training window and before its test
 * window: both read as a flat fold (docs/eval-stats.md).
 * @param {Object[]} rows  ledger summary rows, in ledger order
 * @returns {Object[]} one entry per walk-forward, in order of first appearance, with `rows` (its trials)
 */
function groupWalkForwards(rows) {
    const groups = new Map();
    for (const row of rows) {
        const p = parsePurpose(row.purpose);
        if (!p) continue;
        const key = `${row.family}\u0000${p.id}\u0000${p.config12}\u0000${p.folds}\u0000${p.candidates}`;
        if (!groups.has(key)) {
            groups.set(key, {id: p.id, config12: p.config12, family: row.family, folds: p.folds,
                candidates: p.candidates, entries: []});
        }
        groups.get(key).entries.push({row, p});
    }
    return Array.from(groups.values()).map(summarise);
}

function tallyRole(entries) {
    const out = {seen: entries.length, finished: 0, failed: 0, abandoned: 0};
    for (const e of entries) if (out[e.row.status] !== undefined) out[e.row.status]++;
    return out;
}

function summarise(g) {
    const train = g.entries.filter(e => e.p.role === 'train');
    const test = g.entries.filter(e => e.p.role === 'test');
    const byWindow = new Map();
    for (const e of g.entries) {
        const k = `${e.p.fold}|${e.p.role}|${e.p.role === 'train' ? e.p.candidate : ''}`;
        byWindow.set(k, (byWindow.get(k) || 0) + 1);
    }
    const duplicates = Array.from(byWindow.entries()).filter(([, n]) => n > 1).map(([k, n]) => {
        const [fold, role, candidate] = k.split('|');
        return {fold: Number(fold), role, candidate: candidate || null, trials: n};
    });
    const flatFolds = [];
    for (let k = 1; k <= g.folds; k++) {
        const trainsDone = train.filter(e => e.p.fold === k && e.row.status === 'finished').length;
        if (trainsDone >= g.candidates && !test.some(e => e.p.fold === k)) flatFolds.push(k);
    }
    const t = tallyRole(train);
    const s = tallyRole(test);
    let status = 'complete';
    if (duplicates.length) status = 'ambiguous';
    else if (t.finished < g.folds * g.candidates || s.finished < s.seen) status = 'incomplete';
    return {
        id: g.id, config12: g.config12, family: g.family, folds: g.folds, candidates: g.candidates,
        train: Object.assign({expected: g.folds * g.candidates}, t),
        test: Object.assign({expected_at_most: g.folds}, s),
        flat_folds: flatFolds, duplicates: duplicates,
        not_finished: g.entries.filter(e => e.row.status !== 'finished').map(e => ({trial_id: e.row.trial_id,
            status: e.row.status, fold: e.p.fold, role: e.p.role, candidate: e.p.candidate})),
        status: status,
        rows: g.entries.map(e => Object.assign({walk_forward: e.p}, e.row)),
    };
}

const cannot = (reason, detail) => ({status: 'cannot_compute', reason, detail});

/**
 * The test window of every fold of a complete walk-forward, from the ledger alone. Fold k's test window starts where
 * its training window ends (the training trial's `to`) and ends where fold k + 1's training window ends (consecutive
 * test windows touch, in both modes). The last fold's end is its test trial's `to`; when that fold was flat, it is its
 * start plus the test length in months, read from two consecutive folds.
 * @returns {{status: 'ok', windows: Array<{fold, from_ms, to_ms, trial: ?Object}>} | {status: 'cannot_compute'}}
 */
function testWindows(wf) {
    const trainEnd = [];
    for (let k = 1; k <= wf.folds; k++) {
        const ends = new Set(wf.rows.filter(r => r.walk_forward.role === 'train' && r.walk_forward.fold === k)
            .map(r => Date.parse(r.to)));
        if (ends.size !== 1) {
            return cannot('window_mismatch', `fold ${k}'s training trials do not share one end date`);
        }
        trainEnd.push(Array.from(ends)[0]);
    }
    const windows = [];
    for (let k = 1; k <= wf.folds; k++) {
        const trial = wf.rows.find(r => r.walk_forward.role === 'test' && r.walk_forward.fold === k) || null;
        const from = trainEnd[k - 1];
        let to;
        if (k < wf.folds) to = trainEnd[k];
        else if (trial) to = Date.parse(trial.to);
        else if (wf.folds > 1) to = addMonths(from, monthIndex(trainEnd[1]) - monthIndex(trainEnd[0]));
        else return cannot('no_test_trials', 'the only fold was flat: there is no out-of-sample series');
        if (trial && (Date.parse(trial.from) !== from || Date.parse(trial.to) !== to)) {
            return cannot('window_mismatch', `fold ${k}'s test trial covers ${trial.from} to ${trial.to}, not the ` +
                'window its training trials imply');
        }
        windows.push({fold: k, from_ms: from, to_ms: to, trial});
    }
    return {status: 'ok', windows};
}

/**
 * The stitched out-of-sample weekly R series of a complete walk-forward, from its test trials alone: one calendar of
 * weeks from the first test window's start to the last one's end, and each test trial's `weekly_r` added at its
 * weeks (the week that holds a fold edge gets both folds' exits). A flat fold contributes zeros: it is scored flat,
 * not skipped, as the walk-forward scores it. This is the same series `trials.summariseReturns` gives for the
 * walk-forward's stitched trade log over its out-of-sample span.
 * @param {Object} wf  an entry of groupWalkForwards
 * @param {function(Object): ?{week_start, values}} [seriesOf]  the series of a test trial (default: its `weekly_r`);
 *        the SPA test passes the random-entry series of the trial's run here
 * @returns {{status: 'ok', week_start, values, weeks, test_trials, flat_folds} | {status: 'cannot_compute', reason}}
 */
function stitchedSeries(wf, seriesOf = (row) => row.weekly_r) {
    if (wf.status !== 'complete') {
        return cannot(`walk_forward_${wf.status}`, `walk-forward ${wf.id}: ${wf.train.finished} of ` +
            `${wf.train.expected} training trials finished, ${wf.test.finished} of ${wf.test.seen} test trials ` +
            `finished${wf.duplicates.length ? `, ${wf.duplicates.length} window(s) run more than once` : ''}`);
    }
    if (wf.test.seen === 0) return cannot('no_test_trials', 'every fold was flat: there is no out-of-sample series');
    const tw = testWindows(wf);
    if (tw.status !== 'ok') return tw;
    const first = tw.windows[0].from_ms;
    const start = weekStartMs(first);
    const values = new Array(weekCount(first, tw.windows[tw.windows.length - 1].to_ms)).fill(0);
    const missing = [];
    for (const w of tw.windows) {
        if (!w.trial) continue;
        const s = seriesOf(w.trial);
        if (!s || !Array.isArray(s.values)) {
            missing.push(w.trial.run_id);
            continue;
        }
        if (Date.parse(s.week_start) !== weekStartMs(w.from_ms) || s.values.length !== weekCount(w.from_ms, w.to_ms)) {
            return cannot('window_mismatch', `fold ${w.fold}'s weekly series does not cover its test window`);
        }
        const offset = Math.round((Date.parse(s.week_start) - start) / WEEK_MS);
        s.values.forEach((v, i) => { values[offset + i] += v; });
    }
    if (missing.length) {
        return Object.assign(cannot('test_series_missing', `no weekly series for test run(s) ${missing.join(', ')}`),
            {runs: missing});
    }
    return {status: 'ok', week_start: new Date(start).toISOString().slice(0, 10),
        values: values.map(v => Math.round(v * 1e6) / 1e6), weeks: values.length,
        test_trials: tw.windows.filter(w => w.trial).map(w => w.trial.trial_id), flat_folds: wf.flat_folds.slice()};
}

/**
 * The training trials of the last fold, one per candidate in candidate order: the window every candidate was run on
 * (in anchored mode the widest). These are the columns of the cross-validation matrix of a walk-forward.
 */
function lastFoldTraining(wf) {
    return wf.rows.filter(r => r.walk_forward.role === 'train' && r.walk_forward.fold === wf.folds &&
        r.status === 'finished').sort((a, b) => (a.walk_forward.candidate < b.walk_forward.candidate ? -1 : 1));
}

/**
 * Per candidate, its finished training trial on the latest fold it reached: one trial per parameter set, with no
 * overlapping windows of the same set. The dispersion of trial Sharpe ratios reads these (docs/eval-stats.md).
 */
function widestTraining(wf, configurationOf = () => null) {
    const best = new Map();
    for (const r of wf.rows) {
        if (r.walk_forward.role !== 'train' || r.status !== 'finished') continue;
        const key = JSON.stringify([r.walk_forward.candidate, configurationOf(r)]);
        const prev = best.get(key);
        if (!prev || r.walk_forward.fold > prev.walk_forward.fold) best.set(key, r);
    }
    return Array.from(best.values());
}

module.exports = {
    parsePurpose, groupWalkForwards, stitchedSeries, testWindows, lastFoldTraining, widestTraining, weekStartMs,
    weekCount, addMonths, PURPOSE_RE, MAX_FOLDS,
};
