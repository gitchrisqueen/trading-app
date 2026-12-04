'use strict';

// Issue #227: every backtest CSV writer neutralises a text cell that a spreadsheet would run as a formula.

const {csvCell, FORMULA_START} = require('../src/backtest/csvcell');
const {toCsv} = require('../src/backtest/tradelog');
const wf = require('../src/backtest/walkforward');
const trials = require('../src/backtest/trials');

// [name, a cell that starts with that prefix]
const PREFIXES = [
    ['=', '=1+1'], ['+', '+1+1'], ['-', '-1+1'], ['@', '@SUM(A1)'], ['tab', '\tx'], ['carriage return', '\rx'],
];

describe('csvCell', () => {
    test.each(PREFIXES)('a text cell starting with %s gets one leading apostrophe', (_name, text) => {
        expect(FORMULA_START.test(text)).toBe(true);
        const cell = csvCell(text);
        // A tab needs no quotes, a carriage return does: the apostrophe sits inside the quotes.
        expect(cell === `'${text}` || cell === `"'${text}"`).toBe(true);
    });

    test('an apostrophe goes before the quoting', () => {
        expect(csvCell('\rx')).toBe('"\'\rx"');
        expect(csvCell('=A1,B1')).toBe('"\'=A1,B1"');
    });

    test('a number stays a number, a negative one too', () => {
        expect(csvCell(-1.5)).toBe('-1.5');
        expect(csvCell(Number.NEGATIVE_INFINITY)).toBe('-Infinity');
        expect(csvCell(12)).toBe('12');
    });

    test('empty, plain and quoted text are as before', () => {
        expect(csvCell(null)).toBe('');
        expect(csvCell(undefined)).toBe('');
        expect(csvCell('plain')).toBe('plain');
        expect(csvCell('a,"b"')).toBe('"a,""b"""');
        expect(csvCell(true)).toBe('true');
        expect(csvCell('x=1')).toBe('x=1');
    });

    test('an array that prints as formula text is guarded', () => {
        expect(csvCell(['=1'])).toBe("'=1");
    });
});

describe.each(PREFIXES)('the CSV writers, a text cell starting with %s', (_name, text) => {
    const guarded = `'${text}`;

    test('tradelog toCsv guards the cell and leaves a negative number alone', () => {
        const body = toCsv([{trade_id: 1, uid: text, r_multiple: -2.5}]).split('\n').slice(1).join('\n');
        expect(body.includes(guarded) || body.includes(`"${guarded}"`)).toBe(true);
        expect(body).toContain(',-2.5,');
    });

    test('walk-forward tradesToCsv guards the cell and leaves negative numbers alone', () => {
        const csv = wf.tradesToCsv([{trade_id: 1, uid: text, r_multiple: -2.5, fold: -1}]);
        expect(csv.includes(guarded) || csv.includes(`"${guarded}"`)).toBe(true);
        expect(csv).toContain(',-2.5,');
        expect(csv).toContain(',-1,');
    });

    test('walk-forward equityToCsv guards the cell and leaves negative numbers alone', () => {
        const csv = wf.equityToCsv([{trade_id: text, fold: 1, exit_time: 'x', r_multiple: -1, cumulative_r: -3}]);
        expect(csv.includes(guarded) || csv.includes(`"${guarded}"`)).toBe(true);
        expect(csv).toContain(',-1,-3\n');
    });

    test('the trial table guards the cell through the same function', () => {
        const csv = trials.tableToCsv([{trial_id: text}]);
        expect(csv.includes(guarded) || csv.includes(`"${guarded}"`)).toBe(true);
    });
});
