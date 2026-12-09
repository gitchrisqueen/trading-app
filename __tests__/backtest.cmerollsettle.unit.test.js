/*
 * Unit tests for src/backtest/cmerollsettle.js, the `--roll-settle` section of scripts/data/check-cme-calendar.js and
 * the settlements reader of futuresguard.js (issue #547). Synthetic fixtures only: invented rolls and settlements.
 * No real data, no network.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const settle = require('../src/backtest/cmerollsettle');
const {sessionBounds} = require('../src/backtest/cmesessions');
const guard = require('../src/backtest/futuresguard');
const script = require('../scripts/data/check-cme-calendar');

const SECRET_PRICE = 4321.75;
const openOf = (date) => sessionBounds(date).openMs;

/** Thu 4 Jan decides a roll effective Fri 5 Jan; Fri 5 Jan decides one effective Mon 8 Jan. */
const SCHEDULE = [
    {decisionDate: '2024-01-04', effectiveDate: '2024-01-05', from: 'ESH2024', to: 'ESM2024'},
    {decisionDate: '2024-01-05', effectiveDate: '2024-01-08', from: 'ESM2024', to: 'ESU2024'},
];
/** A roll as `continuousSeries` returns it: `gap` is old close minus new close, in points. */
const roll = (s, gapPoints) => ({atMs: openOf(s.effectiveDate), from: s.from, to: s.to, gap: gapPoints,
    refTimeMs: openOf(s.effectiveDate) - 60000});
const ROLLS = [roll(SCHEDULE[0], 2.5), roll(SCHEDULE[1], -0.75)];
const final = (symbol, sessionDate, price, flags = 7) => ({symbol, sessionDate, price, flags});
/** Old minus new settlement on the 4th is 2.5 points = 10 ticks, the same as the gap. */
const SETTLEMENTS = [final('ESH2024', '2024-01-04', 4000), final('ESM2024', '2024-01-04', 3997.5),
    final('ESM2024', '2024-01-05', 3990), final('ESU2024', '2024-01-05', 3990.75)];

const rows = (overrides = {}) => settle.rollSettleRows({root: 'ES', rolls: ROLLS, scheduleRolls: SCHEDULE,
    tickSize: 0.25, openMsOf: openOf, settlements: settle.finalSettlementIndex(SETTLEMENTS), ...overrides});
const withIndex = (list, overrides = {}) => rows({settlements: settle.finalSettlementIndex(list), ...overrides});

describe('finalSettlementIndex', () => {
    test('keeps final rows and ignores a row without the final flag', () => {
        const index = settle.finalSettlementIndex([final('ESH2024', '2024-01-04', 1, 7),
            final('ESM2024', '2024-01-04', 2, 6), final('ESU2024', '2024-01-04', 3, 1)]);
        expect([...index.keys()]).toEqual(['ESH2024|2024-01-04', 'ESU2024|2024-01-04']);
    });

    test('refuses a row dated at or after 2025-12-01 and takes the last day before it', () => {
        expect(() => settle.finalSettlementIndex([final('ESZ2025', '2025-12-01', 1)]))
            .toThrow(/at or after 2025-12-01/);
        expect(() => settle.finalSettlementIndex([final('ESZ2025', '2026-01-02', 1)])).toThrow(RangeError);
        expect(settle.finalSettlementIndex([final('ESZ2025', '2025-11-30', 1)]).size).toBe(1);
    });
});

describe('rollSettleRows', () => {
    test('the spread is old settlement minus new settlement, on the trade date the roll was decided in', () => {
        const [a, b] = rows();
        expect(a).toEqual({root: 'ES', effectiveDate: '2024-01-05', decisionDate: '2024-01-04', gapTicks: 10,
            spreadTicks: 10, diffTicks: 0, status: 'pass'});
        // old 3990 minus new 3990.75 is -0.75 points = -3 ticks, the gap -0.75 points = -3 ticks
        expect(b).toMatchObject({effectiveDate: '2024-01-08', decisionDate: '2024-01-05', gapTicks: -3,
            spreadTicks: -3, diffTicks: 0, status: 'pass'});
    });

    test('a reversed sign shows as a large difference, not as a pass', () => {
        const flipped = [final('ESH2024', '2024-01-04', 3997.5), final('ESM2024', '2024-01-04', 4000)];
        expect(withIndex(flipped)[0]).toMatchObject({spreadTicks: -10, diffTicks: 20, status: 'fail'});
    });

    test('a settlement on the effective date, not the decision date, is not used', () => {
        const wrongDay = [final('ESH2024', '2024-01-05', 4000), final('ESM2024', '2024-01-05', 3997.5)];
        expect(withIndex(wrongDay)[0]).toMatchObject({spreadTicks: null, diffTicks: null, status: 'no settlement'});
    });

    test('a roll missing either contract settlement is "no settlement", and a non-final one is ignored', () => {
        const noOld = SETTLEMENTS.filter((r) => r.symbol !== 'ESH2024');
        const noNew = SETTLEMENTS.filter((r) => r.symbol !== 'ESM2024' || r.sessionDate !== '2024-01-04');
        const notFinal = SETTLEMENTS.map((r) => (r.symbol === 'ESM2024' && r.sessionDate === '2024-01-04' ?
            {...r, flags: 6} : r));
        for (const list of [noOld, noNew, notFinal]) {
            expect(withIndex(list)[0]).toMatchObject({gapTicks: 10, spreadTicks: null, diffTicks: null,
                status: 'no settlement'});
        }
        expect(withIndex(noOld)[1].status).toBe('pass');
    });

    test('the tolerance edge: exactly 4 ticks passes for ES and NQ, exactly 10 for GC, one more fails', () => {
        const spreadOf = (ticks) => [final('ESH2024', '2024-01-04', 4000),
            final('ESM2024', '2024-01-04', 4000 - ticks * 0.25)];
        const edge = (root, ticks) => withIndex(spreadOf(ticks), {root})[0];
        // gap is 10 ticks, so a spread of 10 - d ticks gives a difference of d
        expect(edge('ES', 6).status).toBe('pass');
        expect(edge('ES', 6).diffTicks).toBe(4);
        expect(edge('ES', 5).status).toBe('fail');
        expect(edge('NQ', 14).diffTicks).toBe(-4);
        expect(edge('NQ', 14).status).toBe('pass');
        expect(edge('NQ', 15).status).toBe('fail');
        expect(edge('GC', 0).diffTicks).toBe(10);
        expect(edge('GC', 0).status).toBe('pass');
        expect(edge('GC', -1).diffTicks).toBe(11);
        expect(edge('GC', -1).status).toBe('fail');
        expect(edge('GC', 20).status).toBe('pass');
        expect(edge('GC', 21).status).toBe('fail');
    });

    test('the tolerances are the ruling: 10 ticks for GC, 4 for ES and NQ', () => {
        expect(settle.TOLERANCE_TICKS).toEqual({GC: 10, ES: 4, NQ: 4});
        expect(Object.isFrozen(settle.TOLERANCE_TICKS)).toBe(true);
    });

    test('a roll decided at or after the boundary, a stray roll, a bad tick size and an unknown root refuse', () => {
        const late = [{decisionDate: '2025-12-01', effectiveDate: '2025-12-02', from: 'ESZ2025', to: 'ESH2026'}];
        const lateRoll = [{atMs: openOf('2025-12-02'), from: 'ESZ2025', to: 'ESH2026', gap: 1}];
        expect(() => rows({rolls: lateRoll, scheduleRolls: late})).toThrow(/at or after 2025-12-01/);
        const stray = [{...ROLLS[0], atMs: ROLLS[0].atMs + 60000}];
        expect(() => rows({rolls: stray})).toThrow(/no scheduled roll for ESH2024 to ESM2024/);
        expect(() => rows({tickSize: 0})).toThrow(/tickSize must be above 0/);
        expect(() => rows({root: 'CL'})).toThrow(/no tolerance for root CL/);
    });

    test('the rows hold ticks, never a settlement price', () => {
        expect(JSON.stringify(rows())).not.toMatch(/4000|3997|3990/);
    });
});

describe('counts and text', () => {
    const list = (diffs, root = 'ES') => diffs.map((d, i) => ({root, effectiveDate: `d${i}`, decisionDate: `t${i}`,
        gapTicks: 0, spreadTicks: d === null ? null : -d, diffTicks: d,
        status: d === null ? 'no settlement' : Math.abs(d) <= settle.TOLERANCE_TICKS[root] ? 'pass' : 'fail'}));

    test('max and median of the absolute difference, over the rolls that have both settlements', () => {
        expect(settle.rollSettleCounts(list([1, -3, 2]), 'ES')).toEqual({root: 'ES', tolerance: 4, rolls: 3, passed: 3,
            failed: 0, noSettlement: 0, maxAbsDiff: 3, medianAbsDiff: 2, pass: true});
        const four = settle.rollSettleCounts(list([-1, 4, 2, 5]), 'ES');
        expect(four).toMatchObject({passed: 3, failed: 1, maxAbsDiff: 5, medianAbsDiff: 3, pass: false});
    });

    test('a roll with no settlement is not a pass, and an empty root is not a pass', () => {
        const c = settle.rollSettleCounts(list([1, null]), 'ES');
        expect(c).toMatchObject({rolls: 2, passed: 1, noSettlement: 1, maxAbsDiff: 1, medianAbsDiff: 1, pass: false});
        expect(settle.rollSettleCounts([], 'GC')).toMatchObject({rolls: 0, maxAbsDiff: null, medianAbsDiff: null,
            pass: false, tolerance: 10});
    });

    test('the text holds the sign definition, the table and the counts, and never a price', () => {
        const text = settle.formatRollSettleReport([{root: 'ES', rows: rows()}, {root: 'GC', rows: []}]);
        expect(text).toContain('old final settlement minus new final settlement');
        expect(text).toContain('ES: 2 rolls, tolerance 4 ticks, 2 pass, 0 fail, 0 with no settlement, ' +
            'max |difference| 0, median |difference| 0, PASS');
        expect(text).toContain('| ES | 2024-01-05 | 2024-01-04 | 10 | 10 | 0 | pass |');
        expect(text).toContain('GC: 0 rolls, tolerance 10 ticks, 0 pass, 0 fail, 0 with no settlement, ' +
            'max |difference| none, median |difference| none, NOT PASSED');
        const none = settle.formatRollSettleReport([{root: 'ES', rows: withIndex([])}]);
        expect(none).toContain('| ES | 2024-01-05 | 2024-01-04 | 10 | none | none | no settlement |');
        expect(text).not.toContain(String(SECRET_PRICE));
    });
});

describe('check script', () => {
    const series = () => ({rolls: ROLLS, schedule: {rolls: SCHEDULE}});

    test('--roll-settle reads settlements through the reader it is given and the series through the loader', () => {
        const asked = [];
        const load = (args) => {
            asked.push(args);
            return series();
        };
        const readSettlements = jest.fn(() => SETTLEMENTS);
        const text = script.rollSettle({dataset: 'set', roots: ['ES'], load, readSettlements});
        expect(asked).toEqual([{dataset: 'set', root: 'ES', from: Date.UTC(2018, 11, 1),
            to: guard.FUTURES_BOUNDARY_MS}]);
        expect(readSettlements).toHaveBeenCalledWith({dataset: 'set'});
        expect(text).toContain('ES: 2 rolls, tolerance 4 ticks, 2 pass, 0 fail');
        expect(text).not.toContain(String(SECRET_PRICE));
        // a series without a roll reference says so (#555)
        expect(text).toContain('ES: every roll uses the minute rule (no settlement reference)');
    });

    test('minuteVsSpreadCounts: the reference-minute gap against the spread, on settled rolls only (#555)', () => {
        const given = (minuteGap, gapPoints) => ({gap: gapPoints, minuteGap, gapSource: 'given'});
        // 4 ticks off is within ES's tolerance, 4.25 ticks is beyond; a fallback roll is not counted
        const rolls = [given(2.5, 2.5), given(3.5, 2.5), given(-1, 0.0625), {gap: 1}, given(NaN, 1)];
        expect(settle.minuteVsSpreadCounts(rolls, 'ES', 0.25)).toEqual({root: 'ES', tolerance: 4, settled: 3,
            within: 2, beyond: 1});
        expect(settle.minuteVsSpreadCounts([], 'GC', 0.1)).toEqual({root: 'GC', tolerance: 10, settled: 0, within: 0,
            beyond: 0});
        expect(() => settle.minuteVsSpreadCounts(rolls, 'ES', 0)).toThrow(/tickSize/);
        expect(() => settle.minuteVsSpreadCounts(rolls, 'CL', 0.01)).toThrow(/no tolerance/);
    });

    test('--roll-settle says its differences are 0 by construction and prints the independent counts (#555)', () => {
        const rolls = ROLLS.map((r) => Object.assign({}, r, {minuteGap: r.gap + 0.25, gapSource: 'given'}));
        const load = () => ({rolls, schedule: {rolls: SCHEDULE}});
        const text = script.rollSettle({dataset: 'set', roots: ['ES'], load, readSettlements: () => SETTLEMENTS});
        expect(text).toContain('are 0 by construction');
        expect(text).toContain('ES: 2 rolls with a settlement spread, 2 with the reference-minute gap within 4 ticks ' +
            'of it, 0 beyond');
        expect(text).not.toContain(String(SECRET_PRICE));
    });

    test('--roll-settle prints the roll reference counts of each series, counts only (#555)', () => {
        // invented counts and dates (no real data): 9 rolls, 7 from the settlement spread, 2 fallbacks
        const reference = {rule: 'final-settlement-spread', root: 'GC', published_at_ct: '12:35 CT', rolls: 9,
            from_settlement: 7, fallbacks: 2,
            fallback_rolls: [{decision_date: '2024-02-14'}, {decision_date: '2024-06-12'}]};
        const load = () => Object.assign(series(), {rollReference: reference});
        const text = script.rollSettle({dataset: 'set', roots: ['ES'], load, readSettlements: () => SETTLEMENTS});
        expect(text).toContain('Roll reference of the series (issue #555)\nES: 9 rolls, 7 from the final ' +
            'settlement spread (published by 12:35 CT, assumed), 2 fell back to the minute rule');
        expect(text).not.toContain('2024-02-14');
        expect(text).not.toContain('2024-06-12');
    });

    test('a reader that returns a boundary row stops the report', () => {
        const readSettlements = () => [final('ESZ2025', '2025-12-01', 1)];
        expect(() => script.rollSettle({dataset: 'set', roots: ['ES'], load: series, readSettlements}))
            .toThrow(/at or after 2025-12-01/);
    });

    test('the flag parses and is off by default', () => {
        expect(script.parseArgs(['--data', 'x', '--roll-settle']).rollSettle).toBe(true);
        expect(script.parseArgs(['--data', 'x']).rollSettle).toBe(false);
    });
});

describe('loadFuturesSettlements', () => {
    const HEADER = 'symbol,instrument_id,session_date,settlement_price,stat_flags';
    let dir;
    const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
    /** Writes a dataset with a top-level manifest that lists the settlements file; `listed` overrides its sha. */
    function write(lines, {listed, header = HEADER} = {}) {
        const text = `${header}\n${lines.map((l) => `${l}\n`).join('')}`;
        fs.writeFileSync(path.join(dir, 'settlements.csv'), text);
        const files = listed === null ? {} : {'settlements.csv': {sha256: listed || sha(text), bytes: text.length}};
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({format: 'cme-futures-1', files}));
    }
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-guard-test-'));
    });
    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(dir, {recursive: true, force: true});
    });
    const code = (fn) => {
        try {
            fn();
        } catch (err) {
            return err.code;
        }
        return 'allowed';
    };

    test('drops every row dated at or after 2025-12-01 while reading, and counts them', () => {
        write(['ESZ2025,1,2025-11-28,100.25,7', 'ESZ2025,1,2025-11-30,101,7', 'ESZ2025,1,2025-12-01,102,7',
            'ESH2026,2,2026-03-01,103,7', 'ESH2026,2,2025-12-02,104,7']);
        const rows = guard.loadFuturesSettlements({dataset: dir});
        expect([...rows]).toEqual([{symbol: 'ESZ2025', sessionDate: '2025-11-28', price: 100.25, flags: 7},
            {symbol: 'ESZ2025', sessionDate: '2025-11-30', price: 101, flags: 7}]);
        expect(rows.heldBack).toBe(3);
        expect(JSON.stringify(rows)).not.toMatch(/102|103|104/);
    });

    // The default document is the committed pre-registration; give the default path a document of its own so these
    // tests do not depend on whether the committed one holds a freeze block yet.
    const defaultDoc = (text) => {
        const real = fs.readFileSync;
        const target = path.resolve(guard.DEFAULT_PREREG_DOC);
        return jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) =>
            (typeof file === 'string' && path.resolve(file) === target ? text : real.call(fs, file, ...rest)));
    };

    test('an approval id follows the bar guard (#555): refused while the freeze block lists none', () => {
        write(['ESZ2025,1,2025-11-28,100,7']);
        const spy = defaultDoc('# Futures\nNo freeze block in this document.\n');
        // the default document has no freeze block: every id refuses, as loadFuturesBars does
        expect(code(() => guard.loadFuturesSettlements({dataset: dir, approvalId: 'any-id'}))).toBe('FREEZE_UNREADY');
        expect(code(() => guard.loadFuturesSettlements({dataset: dir, approvalId: 'any-id',
            to: '2026-01-01T00:00:00Z'}))).toBe('FREEZE_UNREADY');
        expect(code(() => guard.loadFuturesSettlements({dataset: dir, approvalId: ''}))).toBe('PAST_BOUNDARY');
        expect(code(() => guard.loadFuturesSettlements({dataset: dir, approvalId: null}))).toBe('allowed');
        // no id and a range past the boundary refuses before anything is read
        expect(code(() => guard.loadFuturesSettlements({dataset: dir, to: '2025-12-01T00:00:01Z'})))
            .toBe('PAST_BOUNDARY');
        spy.mockRestore();
    });

    test('an approval id the default document lists is decided by that list, not by the missing block', () => {
        write(['ESZ2025,1,2025-11-28,100,7']);
        const sha = 'a'.repeat(40);
        const spy = defaultDoc('# Futures\n<!-- futures-freeze:start -->\n- Futures-read approval id: '
            + `\`synthetic-listed-id\`\n- Futures frozen commit: \`${sha}\`\n<!-- futures-freeze:end -->\n`);
        // a listed id is not refused for want of a block; an unlisted one is refused for not being listed
        expect(code(() => guard.loadFuturesSettlements({dataset: dir, approvalId: 'other-id',
            to: '2026-01-01T00:00:00Z'}))).toBe('BAD_APPROVAL');
        expect(code(() => guard.loadFuturesSettlements({dataset: dir, approvalId: ''}))).toBe('PAST_BOUNDARY');
        spy.mockRestore();
    });

    test('a `to` before the boundary keeps only rows dated before its UTC day', () => {
        write(['ESZ2025,1,2025-11-26,100,7', 'ESZ2025,1,2025-11-27,101,7', 'ESZ2025,1,2025-11-28,102,7']);
        const rows = guard.loadFuturesSettlements({dataset: dir, to: Date.UTC(2025, 10, 27, 23)});
        expect(rows.map((r) => r.sessionDate)).toEqual(['2025-11-26']);
        expect(rows.heldBack).toBe(2);
        expect(guard.loadFuturesSettlements({dataset: dir, to: '2025-12-01T00:00:00Z'})).toHaveLength(3);
    });

    test('a file that differs from the manifest, an unlisted file, a bad header and a bad row refuse', () => {
        write(['ESZ2025,1,2025-11-28,100,7'], {listed: 'a'.repeat(64)});
        expect(code(() => guard.loadFuturesSettlements({dataset: dir}))).toBe('SHA_MISMATCH');
        write(['ESZ2025,1,2025-11-28,100,7'], {listed: null});
        expect(code(() => guard.loadFuturesSettlements({dataset: dir}))).toBe('SHA_MISMATCH');
        for (const body of ['null', '{}', '{"files":{}}']) {
            write(['ESZ2025,1,2025-11-28,100,7']);
            fs.writeFileSync(path.join(dir, 'manifest.json'), body);
            expect(code(() => guard.loadFuturesSettlements({dataset: dir}))).toBe('SHA_MISMATCH');
        }
        write(['ESZ2025,1,2025-11-28,100,7'], {header: 'symbol,price'});
        expect(code(() => guard.loadFuturesSettlements({dataset: dir}))).toBe('MANIFEST');
        write(['ESZ2025,1,2025-11-28,100']);
        expect(code(() => guard.loadFuturesSettlements({dataset: dir}))).toBe('MANIFEST');
        for (const price of ['', 'abc', '0', '-1', 'NaN']) {
            write([`ESZ2025,1,2025-11-28,${price},7`]);
            expect(code(() => guard.loadFuturesSettlements({dataset: dir}))).toBe('MANIFEST');
        }
        write(['ESZ2025,1,2025-12-01,,7']);
        expect(guard.loadFuturesSettlements({dataset: dir}).heldBack).toBe(1);
        write(['ESZ2025,1,28/11/2025,100,7']);
        expect(code(() => guard.loadFuturesSettlements({dataset: dir}))).toBe('MANIFEST');
    });

    test('a missing dataset or an absent argument refuses', () => {
        expect(code(() => guard.loadFuturesSettlements({dataset: path.join(dir, 'none')}))).toBe('MANIFEST');
        expect(code(() => guard.loadFuturesSettlements({}))).toBe('MANIFEST');
        expect(code(() => guard.loadFuturesSettlements())).toBe('MANIFEST');
    });
});
