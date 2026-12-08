/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const {backAdjust, BackAdjustError, MAX_LOOKBACK_BARS} = require('../src/backtest/backadjust');

const MIN = 60000;
const T0 = Date.UTC(2024, 0, 1);

/** A store of `n` 1-minute bars from `start`; the price of bar i is level(i). `skip` drops bar indexes. */
function store(start, n, level, skip = () => false) {
    const rows = [];
    for (let i = 0; i < n; i++) if (!skip(i)) rows.push(i);
    const col = (f) => Float64Array.from(rows.map(f));
    return {
        length: rows.length,
        time: col((i) => start + i * MIN),
        open: col((i) => level(i)),
        high: col((i) => level(i) + 1),
        low: col((i) => level(i) - 1),
        close: col((i) => level(i) + 0.5),
        volume: col(() => 10),
    };
}

/** Contract A runs 0..100 at 100 + i, contract B 0..100 at 130 + i (a basis of 30 over A). Roll at minute 50. */
function twoContracts() {
    return {
        bars: {A: store(T0, 101, (i) => 100 + i), B: store(T0, 101, (i) => 130 + i)},
        rolls: [{atMs: T0 + 50 * MIN, from: 'A', to: 'B'}],
    };
}

describe('backAdjust, one roll', () => {
    test('the adjusted series is continuous at the roll and carries the old contract level', () => {
        const s = backAdjust(twoContracts());
        expect(s.length).toBe(101);
        expect(s.contracts).toEqual(['A', 'B']);
        // before the roll: contract A as it is
        expect(s.close[49]).toBe(149.5);
        expect(s.contract[49]).toBe(0);
        expect(s.offset[49]).toBe(0);
        // gap = A close at minute 49 (149.5) - B close at minute 49 (179.5) = -30
        expect(s.rolls).toEqual([{atMs: T0 + 50 * MIN, from: 'A', to: 'B', refTimeMs: T0 + 49 * MIN, fromPrice: 149.5,
            toPrice: 179.5, gap: -30, offsetAfter: -30}]);
        // at and after the roll: contract B shifted by -30, so it continues A's level
        expect(s.contract[50]).toBe(1);
        expect(s.offset[50]).toBe(-30);
        expect(s.close[50]).toBe(150.5);
        expect(s.open[50]).toBe(150);
        expect(s.close[100]).toBe(200.5);
        // fills use the held contract's own prices
        expect(s.rawClose[50]).toBe(180.5);
        expect(s.rawOpen[50]).toBe(180);
        expect(s.rawHigh[50]).toBe(181);
        expect(s.rawLow[50]).toBe(179);
        expect(s.rawClose[49]).toBe(149.5);
        expect(s.volume[0]).toBe(10);
        expect(s.minAdjustedLow).toBe(99);
        expect(s.stoppedBefore).toBeNull();
    });

    test('both contracts hold bars on the roll minute: only the new contract is used from the roll on', () => {
        const s = backAdjust(twoContracts());
        const at = Array.from(s.time).indexOf(T0 + 50 * MIN);
        expect(s.contract[at]).toBe(1);
        expect(s.time.length).toBe(new Set(Array.from(s.time)).size);
    });

    test('a window keeps only its bars, with the offset of the whole history before it', () => {
        const s = backAdjust({...twoContracts(), fromMs: T0 + 60 * MIN, toMs: T0 + 70 * MIN});
        expect(s.length).toBe(10);
        expect(s.time[0]).toBe(T0 + 60 * MIN);
        expect(s.offset[0]).toBe(-30);
        expect(s.rolls).toHaveLength(1);
        const early = backAdjust({...twoContracts(), toMs: T0 + 50 * MIN});
        expect(early.length).toBe(50);
        expect(early.rolls).toEqual([]);
    });

    test('the reference minute is the last one both contracts have, when the newest bars are missing', () => {
        const bars = {A: store(T0, 101, (i) => 100 + i, (i) => i === 49 || i === 48),
            B: store(T0, 101, (i) => 130 + i, (i) => i === 49)};
        const s = backAdjust({bars, rolls: [{atMs: T0 + 50 * MIN, from: 'A', to: 'B'}]});
        expect(s.rolls[0].refTimeMs).toBe(T0 + 47 * MIN);
        expect(s.rolls[0].gap).toBe(-30);
                // a roll with no shared minute in the look-back is refused, not guessed
        const lonely = {A: store(T0, 100, (i) => 100 + i, (i) => i >= 20 && i < 60),
            B: store(T0, 100, (i) => 130 + i, (i) => i < 40)};
        expect(() => backAdjust({bars: lonely, rolls: [{atMs: T0 + 50 * MIN, from: 'A', to: 'B'}], initial: 'A'}))
            .toThrow(expect.objectContaining({code: 'NO_REFERENCE'}));
        expect(MAX_LOOKBACK_BARS).toBe(60);
    });
});

describe('backAdjust, several rolls and the end of data', () => {
    function three() {
        return {
            bars: {A: store(T0, 101, (i) => 100 + i), B: store(T0, 201, (i) => 110 + i),
                C: store(T0, 301, (i) => 90 + i)},
            rolls: [{atMs: T0 + 50 * MIN, from: 'A', to: 'B'}, {atMs: T0 + 150 * MIN, from: 'B', to: 'C'}],
        };
    }

    test('gaps add up and every contract keeps its own raw prices', () => {
        const s = backAdjust(three());
        // roll 1: A close 149.5 - B close 159.5 = -10; roll 2: B close 259.5 - C close 239.5 = +20
        expect(s.rolls.map((r) => r.gap)).toEqual([-10, 20]);
        expect(s.offset[49]).toBe(0);
        expect(s.offset[50]).toBe(-10);
        expect(s.offset[149]).toBe(-10);
        expect(s.offset[150]).toBe(10);
        expect(s.contracts).toEqual(['A', 'B', 'C']);
        expect(Array.from(s.contract.slice(148, 152))).toEqual([1, 1, 2, 2]);
        expect(s.rawClose[150]).toBe(240.5);
        expect(s.close[150]).toBe(250.5);
        expect(s.length).toBe(301);
    });

    test('a contract that comes back later is the same contract in `contracts`', () => {
        const bars = {A: store(T0, 301, (i) => 100 + i), B: store(T0, 301, (i) => 110 + i)};
        const rolls = [{atMs: T0 + 50 * MIN, from: 'A', to: 'B'}, {atMs: T0 + 150 * MIN, from: 'B', to: 'A'}];
        const s = backAdjust({bars, rolls});
        expect(s.contracts).toEqual(['A', 'B']);
        expect(Array.from(s.contract.slice(49, 51))).toEqual([0, 1]);
        expect(s.contract[150]).toBe(0);
    });

    test('data that ends before a roll ends the series there and reports the roll', () => {
        const input = three();
        input.bars.A = store(T0, 30, (i) => 100 + i);
        const s = backAdjust(input);
        expect(s.length).toBe(30);
        expect(s.stoppedBefore).toEqual(input.rolls[0]);
        expect(s.rolls).toEqual([]);
    });

    test('a new contract with no bar at or after its roll is refused', () => {
        const input = three();
        input.bars.B = store(T0, 40, (i) => 110 + i);
        expect(() => backAdjust(input)).toThrow(expect.objectContaining({code: 'NO_DATA_AFTER_ROLL'}));
    });

    test('no rolls: the initial contract unchanged', () => {
        const s = backAdjust({bars: {A: store(T0, 10, (i) => 100 + i)}, rolls: [], initial: 'A'});
        expect(s.length).toBe(10);
        expect(Array.from(s.offset)).toEqual(new Array(10).fill(0));
        expect(() => backAdjust({bars: {A: store(T0, 10, (i) => i)}, rolls: []})).toThrow(/no starting contract/);
    });

    test('a roll at or after toMs is not applied', () => {
        const s = backAdjust({...three(), toMs: T0 + 50 * MIN});
        expect(s.length).toBe(50);
        expect(s.rolls).toEqual([]);
    });
});

describe('backAdjust is causal', () => {
    // Every price a bar shows, and the offset it carries, depends only on bars strictly before its roll.
    function noisy(seed) {
        let x = seed;
        const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
        const mk = (base) => {
            const s = store(T0, 400, (i) => base + i * 0.5 + rnd() * 20);
            return s;
        };
        return {A: mk(100), B: mk(140), C: mk(95)};
    }
    const rolls = [{atMs: T0 + 120 * MIN, from: 'A', to: 'B'}, {atMs: T0 + 260 * MIN, from: 'B', to: 'C'}];

    function perturb(bars, fromMs) {
        const out = {};
        for (const [name, s] of Object.entries(bars)) {
            const c = {length: s.length};
            for (const col of ['time', 'open', 'high', 'low', 'close', 'volume']) c[col] = Float64Array.from(s[col]);
            for (let i = 0; i < s.length; i++) {
                if (s.time[i] >= fromMs) for (const col of ['open', 'high', 'low', 'close']) c[col][i] += 1000 + i;
            }
            out[name] = c;
        }
        return out;
    }

    test.each([1, 2, 3])('changing every bar at or after t never changes an earlier adjusted bar (seed %i)', (seed) => {
        const bars = noisy(seed);
        const full = backAdjust({bars, rolls});
        for (const t of [T0 + 60 * MIN, T0 + 120 * MIN, T0 + 121 * MIN, T0 + 200 * MIN, T0 + 260 * MIN,
            T0 + 330 * MIN]) {
            const changed = backAdjust({bars: perturb(bars, t), rolls});
            for (let i = 0; i < full.length && full.time[i] < t; i++) {
                for (const col of ['open', 'high', 'low', 'close', 'offset', 'rawClose', 'contract']) {
                    expect(changed[col][i]).toBe(full[col][i]);
                }
            }
            // the offset of the first bar at t is also known before t: it is set by bars strictly before t's roll
            const at = Array.from(full.time).indexOf(t);
            expect(changed.offset[at]).toBe(full.offset[at]);
        }
    });

    test.each([1, 2])('cutting the data at t gives the same bars as the full run (seed %i)', (seed) => {
        const bars = noisy(seed);
        const full = backAdjust({bars, rolls});
        for (const cut of [100, 120, 121, 259, 260, 300]) {
            const part = backAdjust({bars, rolls, toMs: T0 + cut * MIN});
            expect(part.length).toBe(cut);
            for (let i = 0; i < part.length; i++) {
                for (const col of ['time', 'open', 'high', 'low', 'close', 'offset']) {
                    expect(part[col][i]).toBe(full[col][i]);
                }
            }
        }
    });

    test('truncating the new contract right after the roll leaves the earlier bars alone', () => {
        const bars = noisy(7);
        const full = backAdjust({bars, rolls});
        const short = {...bars, B: {...bars.B, length: 130, time: bars.B.time.slice(0, 130),
            open: bars.B.open.slice(0, 130), high: bars.B.high.slice(0, 130), low: bars.B.low.slice(0, 130),
            close: bars.B.close.slice(0, 130), volume: bars.B.volume.slice(0, 130)}};
        const part = backAdjust({bars: short, rolls: rolls.slice(0, 1)});
        for (let i = 0; i < 130; i++) expect(part.close[i]).toBe(full.close[i]);
    });
});

describe('backAdjust input checks', () => {
    const ok = () => twoContracts();

    test('rolls must be an ordered chain of contracts', () => {
        const {bars} = ok();
        const bad = (rolls, initial) => () => backAdjust({bars, rolls, initial});
        expect(bad('x', 'A')).toThrow(expect.objectContaining({code: 'BAD_ROLLS'}));
        expect(bad([null], 'A')).toThrow(/must be \{atMs, from, to\}/);
        expect(bad([{atMs: NaN, from: 'A', to: 'B'}], 'A')).toThrow(/must be \{atMs, from, to\}/);
        expect(bad([{atMs: T0 + 50 * MIN, from: 'B', to: 'A'}], 'A')).toThrow(/rolls out of B but A is held/);
        expect(bad([{atMs: T0 + 50 * MIN, from: 'A', to: 'A'}], 'A')).toThrow(/rolls out of A/);
        expect(bad([{atMs: T0 + 50 * MIN, from: 'A', to: 'B'}, {atMs: T0 + 50 * MIN, from: 'B', to: 'A'}], 'A'))
            .toThrow(/strictly after the previous roll/);
    });

    test('a missing contract or a malformed store is refused', () => {
        const {bars, rolls} = ok();
        expect(() => backAdjust({bars: {A: bars.A}, rolls}))
            .toThrow(expect.objectContaining({code: 'MISSING_CONTRACT'}));
        expect(() => backAdjust({bars: null, rolls})).toThrow(expect.objectContaining({code: 'BAD_BARS'}));
        expect(() => backAdjust({bars: {...bars, B: null}, rolls})).toThrow(/must be a store/);
        expect(() => backAdjust({bars: {...bars, B: {...bars.B, high: undefined}}, rolls})).toThrow(/no "high" column/);
        const nan = {...bars.B, close: Float64Array.from(bars.B.close)};
        nan.close[3] = NaN;
        expect(() => backAdjust({bars: {...bars, B: nan}, rolls})).toThrow(/every column must be finite/);
        const back = {...bars.B, time: Float64Array.from(bars.B.time)};
        back.time[4] = back.time[3];
        expect(() => backAdjust({bars: {...bars, B: back}, rolls})).toThrow(/not strictly increasing/);
    });

    test('bad window and look-back arguments are refused', () => {
        const input = ok();
        expect(() => backAdjust({...input, fromMs: T0 + 10, toMs: T0}))
            .toThrow(expect.objectContaining({code: 'BAD_ARGS'}));
        expect(() => backAdjust({...input, fromMs: NaN})).toThrow(/toMs must be after fromMs/);
        expect(() => backAdjust({...input, maxLookbackBars: 0})).toThrow(/maxLookbackBars/);
        expect(new BackAdjustError('X', 'm')).toBeInstanceOf(Error);
    });
});
