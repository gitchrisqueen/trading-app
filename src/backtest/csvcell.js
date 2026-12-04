'use strict';

/**
 * One CSV cell, shared by every backtest CSV writer (the trial table, the trade log, the walk-forward logs).
 *
 * A spreadsheet runs a text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return as a formula
 * (OWASP, CSV injection). Such a cell gets a leading `'` so the spreadsheet shows it and does not run it; a program
 * that reads the file back strips that one `'`.
 */

const FORMULA_START = /^[=+\-@\t\r]/;

function csvCell(v) {
    if (v === null || v === undefined) return '';
    let text = String(v);
    // A real number stays as it is (a negative mean_r must stay a number). Any other value is text to a spreadsheet,
    // so a string, or an object or array that prints as text, gets a leading apostrophe before the quoting below.
    if (typeof v !== 'number' && FORMULA_START.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

module.exports = {csvCell, FORMULA_START};
