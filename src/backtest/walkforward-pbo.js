/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */
'use strict';

const {weekStartMs, weekCount} = require('./walkforward-trials');

/**
 * S of the go/no-go pre-registration, section 4B, row B2: the number of blocks the weekly series is cut into.
 * Changing it changes the B2 figure, so it is a frozen value.
 */
const B2_BLOCKS = 16;

/**
 * Most folds the B2 path will build a fold table for. The pre-registered G1 layout has 22 (12 + 3 months, 2019-05-01
 * to 2025-11-01), and a 1-month test step over the same research period gives 66, so 100 leaves room above both. Past
 * it the B2 result is `too_many_folds`; the folds are never cut short.
 */
const MAX_B2_FOLDS = 100;

function missingReason(trials, window) {
    if (!trials) return 'missing';
    if (trials.length > 1) return 'duplicate trials';
    const [trial] = trials;
    if (trial.status !== 'finished') return trial.status;
    const series = trial.weekly_r;
    if (!series || !Array.isArray(series.values)) return 'no weekly series';
    if (trial.from !== window.train_from || trial.to !== window.train_to ||
        Date.parse(series.week_start) !== weekStartMs(window.train_from_ms) ||
        series.values.length !== weekCount(window.train_from_ms, window.train_to_ms)) return 'window mismatch';
    return null;
}

/** Build one column per candidate, concatenating each selected window's ledger series in fold order. */
function trainingMatrix(walkForward, folds, minWeeks) {
    const windows = [];
    let end = -Infinity;
    for (const fold of folds) {
        if (fold.train_from_ms < end) continue;
        windows.push(fold);
        end = fold.train_to_ms;
    }
    const weeks = windows.reduce((total, w) => total + weekCount(w.train_from_ms, w.train_to_ms), 0);
    const layout = {training_folds: windows.map(w => w.fold), weeks, parameter_sets: walkForward.candidates};
    const trialsByWindow = new Map();
    for (const row of walkForward.rows) {
        const {role, candidate, fold} = row.walk_forward;
        if (role !== 'train') continue;
        const key = `${candidate}:${fold}`;
        if (!trialsByWindow.has(key)) trialsByWindow.set(key, []);
        trialsByWindow.get(key).push(row);
    }

    const missing = [];
    const columns = [];
    const values = [];
    for (let i = 1; i <= walkForward.candidates; i++) {
        const candidate = `c${String(i).padStart(2, '0')}`;
        const trials = [];
        for (const window of windows) {
            const rows = trialsByWindow.get(`${candidate}:${window.fold}`);
            const reason = missingReason(rows, window);
            if (reason) missing.push({candidate, fold: window.fold, reason});
            else trials.push(rows[0]);
        }
        columns.push(trials.map(row => row.trial_id));
        values.push(trials.flatMap(row => row.weekly_r.values));
    }
    if (missing.length) {
        layout.missing_columns = missing;
        const details = missing.map(({candidate, fold, reason}) => `${candidate} fold ${fold} (${reason})`);
        return {layout, reason: 'training_series_missing', detail: `missing training data: ${details.join(', ')}`};
    }
    if (weeks < minWeeks) {
        return {layout, reason: 'too_few_weeks',
            detail: `non-overlapping training windows give ${weeks} weeks; at least ${minWeeks} weeks are required`};
    }
    return {layout, columns, values};
}

module.exports = {trainingMatrix, B2_BLOCKS, MAX_B2_FOLDS};
