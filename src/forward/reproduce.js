/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The comparison of the reproduction check (section 5.1 of docs/go-no-go/forward-test-carry-testnet.md): a fresh run
 * of the frozen G2 carry config must give the committed fills "field for field" and the committed hedged-day series
 * "point for point". Pure: no file, no clock, no network. The run itself is in scripts/forward/carry-reproduce.js.
 */
'use strict';

/**
 * The path of the first field at which two JSON values differ, or null when they are equal. Objects must hold the
 * same keys; numbers are compared exactly (the committed files hold full-precision numbers).
 */
function firstDifference(actual, expected, path = '') {
    if (Object.is(actual, expected) || actual === expected) {
        return null;
    }
    const plain = (v) => v !== null && typeof v === 'object';
    if (!plain(actual) || !plain(expected) || Array.isArray(actual) !== Array.isArray(expected)) {
        return path || '(value)';
    }
    const keys = Array.isArray(actual) ? [...Array(Math.max(actual.length, expected.length)).keys()] :
        [...new Set([...Object.keys(actual), ...Object.keys(expected)])].sort();
    for (const key of keys) {
        const here = `${path}${Array.isArray(actual) ? `[${key}]` : `.${key}`}`;
        const has = (o) => Object.prototype.hasOwnProperty.call(o, key);
        if (!has(actual) || !has(expected)) {
            return here;
        }
        const found = firstDifference(actual[key], expected[key], here);
        if (found !== null) {
            return found;
        }
    }
    return null;
}

/**
 * Compare two lists row by row.
 * @returns {{equal: boolean, actualRows: number, expectedRows: number, differing: number,
 *            first: ?{index: number, field: string, actual: *, expected: *}}} `differing` counts every index at
 *          which the rows differ, a row missing from the shorter list included; `first` is the lowest such index
 */
function compareRows(actual, expected) {
    const total = Math.max(actual.length, expected.length);
    let differing = 0;
    let first = null;
    for (let i = 0; i < total; i++) {
        const field = i >= actual.length || i >= expected.length ? '(row missing)' :
            firstDifference(actual[i], expected[i]);
        if (field !== null) {
            differing += 1;
            first = first || {index: i, field, actual: actual[i], expected: expected[i]};
        }
    }
    return {equal: differing === 0, actualRows: actual.length, expectedRows: expected.length, differing, first};
}

const clip = (value) => {
    const text = JSON.stringify(value === undefined ? null : value);
    return text.length > 300 ? `${text.slice(0, 300)}...` : text;
};

/** One printed line for a comparison. */
function describe(label, result) {
    if (result.equal) {
        return `${label}: ${result.actualRows} rows, all equal to the committed file`;
    }
    const f = result.first;
    return `${label}: MISMATCH, ${result.differing} of ${Math.max(result.actualRows, result.expectedRows)} rows ` +
        `differ (this run ${result.actualRows}, committed ${result.expectedRows}); first at row ${f.index}, field ` +
        `${f.field}: this run ${clip(f.actual)}, committed ${clip(f.expected)}`;
}

module.exports = {firstDifference, compareRows, describe};
