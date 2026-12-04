/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #301: `weeksCsv` writes every cell through the shared spreadsheet-formula guard (src/backtest/csvcell.js).
 * The summaries are built by hand.
 */

const {weeksCsv} = require('../src/backtest/portfolio');

const PREFIXES = [
    ['=', '=1+1'], ['+', '+1+1'], ['-', '-1+1'], ['@', '@SUM(A1)'], ['tab', '\tx'], ['carriage return', '\rx'],
];

const summary = (labels, weeks) => ({legs: labels.map(label => ({label})), overlap: {weeks}});
const week = (start, cells, trades = 1, legsWithTrades = 1) => ({week_start: start,
    legs: cells.map(([t, r]) => ({trades: t, r})), trades, legs_with_trades: legsWithTrades});

describe('weeksCsv formula guard', () => {
    test.each(PREFIXES)('a leg label starting with %s is guarded in the header', (_name, label) => {
        const csv = weeksCsv(summary([label, 'B'], [week('2024-01-01', [[1, -0.5], [0, 0]])]));
        // a tab needs no quotes, a carriage return does: the apostrophe sits inside the quotes
        expect(csv.includes(`'${label} trades`) || csv.includes(`"'${label} trades`)).toBe(true);
        expect(csv.includes(`'${label} r`) || csv.includes(`"'${label} r`)).toBe(true);
        expect(csv).toContain(',1,-0.5,0,0,1,1\n');
    });

    test('a label that starts with a formula character in the middle of the name is left alone', () => {
        const csv = weeksCsv(summary(['A=1', 'B-2'], []));
        expect(csv).toBe('week_start,A=1 trades,A=1 r,B-2 trades,B-2 r,trades,legs_with_trades\n');
    });

    test('negative R and counts stay numbers; an ordinary table is exactly as before', () => {
        const csv = weeksCsv(summary(['A', 'B'], [week('2024-01-01', [[2, -1.25], [0, 0]], 2, 1),
            week('2024-01-08', [[1, 0.5], [3, -2]], 4, 2)]));
        expect(csv).toBe([
            'week_start,A trades,A r,B trades,B r,trades,legs_with_trades',
            '2024-01-01,2,-1.25,0,0,2,1',
            '2024-01-08,1,0.5,3,-2,4,2',
            '',
        ].join('\n'));
    });

    test('a week_start that is not a date is guarded like any other text cell', () => {
        const csv = weeksCsv(summary(['A'], [week('=1+1', [[1, 1]])]));
        expect(csv.split('\n')[1]).toBe("'=1+1,1,1,1,1");
    });

    test('a label with a comma or a quote is quoted, the quote doubled', () => {
        const csv = weeksCsv(summary(['a,b', 'c"d'], []));
        expect(csv.split('\n')[0]).toBe('week_start,"a,b trades","a,b r","c""d trades","c""d r",trades,' +
            'legs_with_trades');
    });

    test('a summary with no overlap is the header alone', () => {
        expect(weeksCsv({legs: [{label: 'A'}], overlap: null})).toBe(
            'week_start,A trades,A r,trades,legs_with_trades\n');
    });
});
