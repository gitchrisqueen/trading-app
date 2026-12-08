/*
 * Unit tests for src/backtest/cmerollgap.js and the `--roll-gaps` section of scripts/data/check-cme-calendar.js
 * (issue #539). Synthetic fixtures only: invented rolls, bar times and volumes. No real data, no network.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gap = require('../src/backtest/cmerollgap');
const check = require('../src/backtest/cmecalendarcheck');
const {sessionBounds} = require('../src/backtest/cmesessions');
const {FUTURES_BOUNDARY_MS} = require('../src/backtest/futuresguard');
const {backAdjust} = require('../src/backtest/backadjust');
const script = require('../scripts/data/check-cme-calendar');
const {writeSyntheticOverlay} = require('./fixtures/calendar-overlay');

const MIN = 60000;
const SECRET_PRICE = 4321.75;
const closeOf = (date, minuteCt) => sessionBounds(date, minuteCt).closeMs - MIN;
const openOf = (date) => sessionBounds(date).openMs;

/** Scheduled rolls: Thu 5 Jan roll, Mon 8 Jan roll (decided Friday), Tue 9 Jan roll (decided Monday). */
const SCHEDULE = [
    {decisionDate: '2024-01-04', effectiveDate: '2024-01-05', from: 'ESH2024', to: 'ESM2024'},
    {decisionDate: '2024-01-05', effectiveDate: '2024-01-08', from: 'ESM2024', to: 'ESU2024'},
    {decisionDate: '2024-01-08', effectiveDate: '2024-01-09', from: 'ESU2024', to: 'ESZ2024'},
];

const roll = (s, refTimeMs, gapPoints) => ({atMs: openOf(s.effectiveDate), from: s.from, to: s.to, refTimeMs,
    gap: gapPoints, fromPrice: SECRET_PRICE, toPrice: SECRET_PRICE - gapPoints});

const ROLLS = [
    roll(SCHEDULE[0], closeOf('2024-01-04'), 2.5),
    roll(SCHEDULE[1], closeOf('2024-01-05'), -0.75),
    roll(SCHEDULE[2], closeOf('2024-01-08') - 20 * MIN, 0.25),
];
const VOLUMES = {ESH2024: 120, ESM2024: 80, ESU2024: 0, ESZ2024: null};
const volumeAt = (name) => VOLUMES[name];

const rows = (overrides = {}) => gap.rollGapRows({root: 'ES', rolls: ROLLS, scheduleRolls: SCHEDULE, tickSize: 0.25,
    volumeAt, closeMinuteCt: () => 960, ...overrides});

describe('rollGapRows', () => {
    test('the gap in ticks, the distances and the two volumes of each roll', () => {
        const [a, b, c] = rows();
        expect(a).toMatchObject({root: 'ES', effectiveDate: '2024-01-05', gapTicks: 10, minutesBeforeClose: 0,
            fromVolume: 120, toVolume: 80});
        // 17:00 CT is 61 minutes after the 15:59 CT bar of the day before
        expect(a.minutesBeforeRoll).toBe(61);
        expect(b).toMatchObject({gapTicks: -3, minutesBeforeClose: 0, fromVolume: 80, toVolume: 0});
        // Friday 15:59 CT to Sunday 17:00 CT: a weekend is not staleness
        expect(b.minutesBeforeRoll).toBe(2941);
        expect(c).toMatchObject({gapTicks: 1, minutesBeforeClose: 20, fromVolume: 0, toVolume: null});
    });

    test('under the settlement rule (#555) the report keeps the reference minute\'s own gap', () => {
        const settled = [Object.assign({}, ROLLS[0], {gap: 3, minuteGap: 2.5, gapSource: 'given'})];
        expect(gap.rollGapRows({root: 'ES', rolls: settled, scheduleRolls: SCHEDULE, tickSize: 0.25, volumeAt,
            closeMinuteCt: () => 960})[0].gapTicks).toBe(10);
    });

    test('the last minute of an early-close session is its own close, not 16:00 CT', () => {
        const early = [roll(SCHEDULE[0], closeOf('2024-01-04', 735), 1)];
        const sched = [SCHEDULE[0]];
        const run = (closeMinuteCt) => gap.rollGapRows({root: 'ES', rolls: early, scheduleRolls: sched, tickSize: 0.25,
            volumeAt, closeMinuteCt})[0].minutesBeforeClose;
        expect(run(() => 735)).toBe(0);
        expect(run(() => 960)).toBe(225);
    });

    test('a roll the schedule does not hold, and a bad tick size, refuse', () => {
        const stray = [{...ROLLS[0], atMs: ROLLS[0].atMs + MIN}];
        expect(() => rows({rolls: stray})).toThrow(/no scheduled roll for ESH2024 to ESM2024/);
        expect(() => rows({tickSize: 0})).toThrow(/tickSize must be above 0/);
    });

    test('a roll built by backAdjust itself gives the same reference time and gap', () => {
        const store = (closes, vol) => ({length: closes.length, time: Float64Array.from(closes.map((c) => c[0])),
            open: Float64Array.from(closes.map((c) => c[1])), high: Float64Array.from(closes.map((c) => c[1])),
            low: Float64Array.from(closes.map((c) => c[1])), close: Float64Array.from(closes.map((c) => c[1])),
            volume: Float64Array.from(closes.map(() => vol))});
        const t = closeOf('2024-01-04');
        const bars = {
            ESH2024: store([[t - MIN, 100], [t, 101], [openOf('2024-01-05'), 101]], 5),
            ESM2024: store([[t - MIN, 98], [t, 98.5], [openOf('2024-01-05'), 99]], 7),
        };
        const series = backAdjust({bars, rolls: [{atMs: openOf('2024-01-05'), from: 'ESH2024', to: 'ESM2024'}],
            maxLookbackBars: 7200});
        const [r] = gap.rollGapRows({root: 'ES', rolls: series.rolls, scheduleRolls: [SCHEDULE[0]], tickSize: 0.25,
            volumeAt: (name, time) => bars[name].volume[bars[name].time.indexOf(time)], closeMinuteCt: () => 960});
        expect(r).toMatchObject({refTimeMs: t, gapTicks: 10, minutesBeforeClose: 0, fromVolume: 5, toVolume: 7});
    });
});

describe('counts and text', () => {
    test('a zero or missing volume counts as zero volume; stale uses the limit of 5 minutes', () => {
        expect(gap.STALE_MINUTES).toBe(5);
        expect(gap.rollGapCounts(rows())).toEqual({rolls: 3, zeroVolume: 2, stale: 1, gapNotWholeTicks: 0});
        expect(gap.rollGapCounts(rows(), 20).stale).toBe(0);
        expect(gap.rollGapCounts(rows(), 19).stale).toBe(1);
        const odd = [{...rows()[0], gapTicks: 1.5}];
        expect(gap.rollGapCounts(odd).gapNotWholeTicks).toBe(1);
        expect(gap.rollGapCounts([])).toEqual({rolls: 0, zeroVolume: 0, stale: 0, gapNotWholeTicks: 0});
    });

    test('the text holds the table and counts and never a price', () => {
        const text = gap.formatRollGapReport([{root: 'ES', rows: rows()}]);
        expect(text).toContain('ES: 3 rolls, 2 with a zero-volume reference bar, 1 stale, 0 with a gap that is not');
        expect(text).toContain('| 2024-01-05 | ESH2024 to ESM2024 | 2024-01-04T21:59Z | 61 | 0 | 10 | 120 | 80 |');
        expect(text).toContain('| 2024-01-09 | ESU2024 to ESZ2024 | 2024-01-08T21:39Z | 81 | 20 | 1 | 0 | none |');
        expect(text).toContain('more than 5 minutes before the last minute of the session');
        expect(text).not.toContain(String(SECRET_PRICE));
    });
});

/** A dataset in the converter's layout with one ES contract (what `run` reads before the roll section). */
function dataset() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cme-gap-test-'));
    const contract = path.join(dir, 'ES', 'ESH2024');
    fs.mkdirSync(contract, {recursive: true});
    const times = [openOf('2024-01-04'), closeOf('2024-01-04')];
    const csv = `time_ms,open,high,low,close,volume\n${times.map((t) => `${t},1,1,1,1,9`).join('\n')}\n`;
    fs.writeFileSync(path.join(contract, 'bars.csv'), csv);
    const entry = {rows: times.length, sha256: crypto.createHash('sha256').update(csv).digest('hex'),
        from_ms: times[0], to_ms: times[times.length - 1]};
    fs.writeFileSync(path.join(contract, 'manifest.json'), JSON.stringify({resolution: '1',
        files: {'bars.csv': entry}}));
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{"format":"cme-futures-1"}');
    writeSyntheticOverlay(dir);
    fs.writeFileSync(path.join(dir, 'definitions.csv'), `${check.DEFINITIONS_HEADER}\n` +
        `ESH2024,1,ES,${Date.UTC(2024, 2, 15)},0.25,50,IPNT,USD,ESH4\n`);
    return dir;
}

describe('check script', () => {
    const days = ['2024-01-04', '2024-01-05', '2024-01-08', '2024-01-09'];
    const series = () => ({time: days.flatMap((d) => [openOf(d), closeOf(d)]), rolls: ROLLS,
        schedule: {rolls: SCHEDULE}});
    const stores = {ESH2024: [120], ESM2024: [80], ESU2024: [0], ESZ2024: []};

    test('--roll-gaps prints the section through the loader and the store reader it is given', () => {
        const dir = dataset();
        const asked = [];
        const load = (args) => {
            asked.push(args);
            return series();
        };
        const read = [];
        const readStore = ({manifestPath, to}) => {
            read.push(path.relative(dir, manifestPath));
            expect(to).toBe('2025-12-01T00:00:00Z');
            const name = path.basename(path.dirname(manifestPath));
            return {length: 2, time: Float64Array.from(ROLLS.map((r) => r.refTimeMs).slice(0, 2)),
                volume: Float64Array.from([stores[name][0] || 0, stores[name][0] || 0])};
        };
        const run = (argv) => {
            const out = [];
            script.run(argv, (line) => out.push(line), () => new Date(Date.UTC(2026, 11, 8)), load, readStore);
            return out.join('\n');
        };
        expect(run(['--data', dir, '--roots', 'ES'])).not.toContain('Roll gaps');
        expect(asked).toHaveLength(0);
        const text = run(['--data', dir, '--roots', 'ES', '--roll-gaps']);
        expect(asked).toEqual([{dataset: path.resolve(dir), root: 'ES', from: Date.UTC(2018, 11, 1),
            to: FUTURES_BOUNDARY_MS}]);
        expect(text).toContain('ES: 3 rolls, 2 with a zero-volume reference bar, 1 stale');
        expect(text).toContain('| 2024-01-05 | ESH2024 to ESM2024 | 2024-01-04T21:59Z | 61 | 0 | 10 | 120 | 80 |');
        expect(read.sort()).toEqual([path.join('ES', 'ESH2024', 'manifest.json'),
            path.join('ES', 'ESM2024', 'manifest.json'), path.join('ES', 'ESU2024', 'manifest.json'),
            path.join('ES', 'ESZ2024', 'manifest.json')]);
        expect(text).not.toContain(String(SECRET_PRICE));
        expect(text).not.toContain(dir);
    });

    test('volumeIn finds the bar that starts at the time, and null when there is none', () => {
        const store = {length: 3, time: Float64Array.from([10, 20, 30]), volume: Float64Array.from([1, 2, 3])};
        expect(script.volumeIn(store, 20)).toBe(2);
        expect(script.volumeIn(store, 25)).toBeNull();
        expect(script.volumeIn(store, 5)).toBeNull();
        expect(script.volumeIn(store, 31)).toBeNull();
        expect(script.volumeIn({length: 0, time: new Float64Array(0), volume: new Float64Array(0)}, 1)).toBeNull();
    });

    test('the flag parses', () => {
        expect(script.parseArgs(['--data', 'x', '--roll-gaps']).rollGaps).toBe(true);
        expect(script.parseArgs(['--data', 'x']).rollGaps).toBe(false);
    });
});
