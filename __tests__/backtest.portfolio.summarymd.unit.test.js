/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #308: every cell `renderSummary` writes into a Markdown table, and the line that says why the pool was not
 * computed, has its backslash, pipe, bracket, ampersand, less-than sign and line break escaped, so a leg label or an
 * error text cannot break the table or become a link or HTML. The summaries are built by hand.
 */

const {renderSummary} = require('../src/backtest/portfolio');

const leg = (label, extra = {}) => Object.assign({label, run_id: `run-${label.length}`, instrument: 'BTC-PERPETUAL',
    settlement_currency: 'BTC', timeframe_preset: 'daily', timeframes: {HTF: '1D', ITF: 60, LTF: 15},
    from: '2024-01-01', to: '2025-01-01', status: 'finished', trades_with_r: 10, expectancy_r: 0.5,
    bootstrap_ci95: [0.1, 0.9], min_detectable_edge_r: 0.3}, extra);

const pooled = {complete: true, from: '2024-01-01', to: '2025-01-01', trades_with_r: 20, expectancy_r: 0.25,
    bootstrap_ci95: [0, 0.5], min_detectable_edge_r: 0.2};

const summary = (legs, pairs = []) => ({portfolio_id: 'p', legs, pooled, assumptions: ['one assumption'],
    overlap: {summary: {weeks_with_trades: 4, weeks_with_trades_from_2_or_more_legs: 2, trades_in_shared_weeks: 6,
        trades: 8, share_in_shared_weeks: 0.75}, pairs}});

// the table rows of a rendered summary: lines that start with a pipe
const rows = (text) => text.split('\n').filter(l => l.startsWith('|'));
// cells of one row: split at pipes that are not escaped (a backslash before the pipe)
const cells = (row) => row.split(/(?<!\\)\|/).slice(1, -1);

describe('renderSummary table cells', () => {
    test('an ordinary summary is exactly as before', () => {
        const text = renderSummary(summary([leg('A'), leg('B')], [{a: 'A', b: 'B', weeks_compared: 4,
            weeks_both_traded: 2, weekly_r_correlation: 0.5}]));
        expect(rows(text)).toEqual([
            '| Leg | Run | Instrument (settles in) | Timeframes | Range | Status | Trades with R | Mean R | ' +
                '95% interval | Smallest provable edge (R) |',
            '|---|---|---|---|---|---|---|---|---|---|',
            '| A | run-1 | BTC-PERPETUAL (BTC) | daily (1D / 60 / 15) | 2024-01-01 to 2025-01-01 | finished | 10 | ' +
                '0.500 | 0.100 to 0.900 | 0.300 |',
            '| B | run-1 | BTC-PERPETUAL (BTC) | daily (1D / 60 / 15) | 2024-01-01 to 2025-01-01 | finished | 10 | ' +
                '0.500 | 0.100 to 0.900 | 0.300 |',
            '| Pooled | | | | 2024-01-01 to 2025-01-01 | | 20 | 0.250 | 0.000 to 0.500 | 0.200 |',
            '| Leg A | Leg B | Weeks compared | Weeks both traded | Correlation of weekly R |',
            '|---|---|---|---|---|',
            '| A | B | 4 | 2 | 0.500 |',
        ]);
    });

    test('a pipe in a label is escaped and the row keeps its cell count', () => {
        const text = renderSummary(summary([leg('a|b')]));
        const row = rows(text)[2];
        expect(row.startsWith('| a\\|b | ')).toBe(true);
        expect(cells(row)).toHaveLength(10);
    });

    test('a newline or carriage return in an error text becomes a break, not a new line', () => {
        const error = 'E: bad\nsecond | line\r\nthird';
        const text = renderSummary(summary([leg('A', {status: 'failed', error})]));
        const row = rows(text)[2];
        expect(row).toContain('failed: E: bad<br>second \\| line<br>third');
        expect(cells(row)).toHaveLength(10);
        // every table line is one physical line: the three header and row lines are all still found
        expect(rows(text).filter(r => r.startsWith('| A '))).toHaveLength(1);
    });

    test('a backslash is escaped first, so a label ending in one cannot escape the next separator', () => {
        const text = renderSummary(summary([leg('A\\')]));
        const row = rows(text)[2];
        expect(row.startsWith('| A\\\\ | ')).toBe(true);
        expect(cells(row)).toHaveLength(10);
    });

    test('pair labels in the overlap table are escaped too', () => {
        const text = renderSummary(summary([leg('a|b'), leg('c\nd')], [{a: 'a|b', b: 'c\nd', weeks_compared: 4,
            weeks_both_traded: 2, weekly_r_correlation: null}]));
        const pair = rows(text).find(r => r.startsWith('| a\\|b | c<br>d |'));
        expect(pair).toBeDefined();
        expect(cells(pair)).toHaveLength(5);
        expect(pair).toContain('n/a');
    });

    test('the other fields written into a leg row are escaped as well', () => {
        const odd = {run_id: 'r|1', instrument: 'I|X', settlement_currency: 'C|Y', timeframe_preset: 'p|q',
            timeframes: null, from: 'f|1', to: 't|2'};
        const row = rows(renderSummary(summary([leg('A', odd)])))[2];
        expect(cells(row)).toHaveLength(10);
        expect(row).toContain('r\\|1');
        expect(row).toContain('I\\|X (C\\|Y)');
        expect(row).toContain('p\\|q');
        expect(row).toContain('f\\|1 to t\\|2');
    });
    test('HTML, a link, an image and a comment in a label or an error text are written as plain text', () => {
        const label = 'a<img src=x>[x](http://e.example)![i](http://e.example)<!-- c -->&amp;';
        const text = renderSummary(summary([leg(label, {status: 'failed', error: label})]));
        const row = rows(text)[2];
        expect(cells(row)).toHaveLength(10);
        expect(row).not.toMatch(/<(?!br>)/);                      // no raw tag or comment: the only `<` is a `<br>`
        expect(row).not.toMatch(/(?<!\\)\[/);                       // no unescaped bracket, so no link or image
        expect(row).toContain('a&lt;img src=x>\\[x\\](http://e.example)!\\[i\\](http://e.example)' +
            '&lt;!-- c -->&amp;amp;');
    });

    test('underscores and asterisks are left alone, so an ordinary label is written as it is', () => {
        const row = rows(renderSummary(summary([leg('leg_1*x')])))[2];
        expect(row.startsWith('| leg_1*x | ')).toBe(true);
    });

    test('the line that says why the pool was not computed is escaped, and a line break cannot start a heading', () => {
        const a = leg('A');
        const b = leg('x\n# injected\n[y](http://e.example)', {status: 'failed', error: 'E: <b>bad</b>'});
        const s = summary([a, b]);
        s.pooled = {complete: false, reason: `${b.label} did not finish with a trade log: ${b.error}`};
        s.overlap = null;
        const text = renderSummary(s);
        const line = text.split('\n').find(l => l.startsWith('Pooled: not computed.'));
        expect(line).toBe('Pooled: not computed. x<br># injected<br>\\[y\\](http://e.example) did not finish with ' +
            'a trade log: E: &lt;b>bad&lt;/b>.');
        expect(text.split('\n').some(l => l.startsWith('# injected'))).toBe(false);
    });
});
