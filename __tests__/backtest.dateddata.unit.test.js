/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 *
 * Dated-contract history (issue #409): the plan, the fetcher's --dated mode on a fake API, and the series read back
 * from what the fetcher wrote. Fixtures only; every network call is a jest mock.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {datedPlan, contractManifestPath, loadDatedSeries, SHORT_TOLERANCE_MS} = require('../src/backtest/dateddata');
const {HoldoutError} = require('../src/backtest/holdout');
const {parseArgs, runAll} = require('../scripts/data/fetch-deribit-history');

const MIN = 60000;
const DAY = 24 * 3600 * 1000;
const at = (iso) => Date.parse(iso);
const FROM = at('2024-03-01T00:00:00Z');
const TO = at('2024-04-03T00:00:00Z');
const ROLL = at('2024-03-22T08:00:00Z');

/** Contract level: BTC-29MAR24 sits 50 under BTC-28JUN24; a slow ramp so the series is not flat. */
const LEVEL = {'BTC-29MAR24': 60000, 'BTC-28JUN24': 60050};
const price = (name, t) => LEVEL[name] + (t - FROM) / MIN / 10;

function okResponse(result) {
    return {ok: true, status: 200, headers: {get: () => null}, json: async () => ({jsonrpc: '2.0', result})};
}

/** A fake Deribit: candles for every minute of a dated contract, `no_data` outside its listing window. */
function fakeApi({listed = () => true} = {}) {
    const calls = [];
    const fetchImpl = jest.fn(async (url) => {
        const u = new URL(url);
        const q = Object.fromEntries(u.searchParams);
        calls.push({method: u.pathname.split('/').pop(), ...q});
        const ticks = [];
        for (let t = Math.ceil(Number(q.start_timestamp) / MIN) * MIN; t <= Number(q.end_timestamp); t += MIN) {
            if (listed(q.instrument_name, t)) ticks.push(t);
        }
        if (!ticks.length) return okResponse({status: 'no_data', ticks: []});
        const col = (f) => ticks.map((t) => f(price(q.instrument_name, t)));
        return okResponse({status: 'ok', ticks, open: col((p) => p), high: col((p) => p + 5), low: col((p) => p - 5),
            close: col((p) => p + 1), volume: ticks.map(() => 3), cost: ticks.map(() => 1)});
    });
    return {fetchImpl, calls};
}

let tmp;
beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dated-test-'));
});
afterEach(() => {
    fs.rmSync(tmp, {recursive: true, force: true});
});

const deps = (api) => ({fetchImpl: api.fetchImpl, sleep: async () => {}, log: () => {}});

async function fetchDated(api) {
    const options = parseArgs(['--dated', '--from', '2024-03-01', '--to', '2024-04-03', '--delay-ms', '0']);
    return runAll({...options, root: path.join(tmp, 'data', 'deribit')}, deps(api));
}

describe('datedPlan', () => {
    test('the contracts, rolls and read windows of a research range', () => {
        const plan = datedPlan(FROM, TO);
        expect(plan.initial).toBe('BTC-29MAR24');
        expect(plan.rolls).toEqual([{atMs: ROLL, from: 'BTC-29MAR24', to: 'BTC-28JUN24'}]);
        expect(plan.contracts).toEqual([
            {name: 'BTC-29MAR24', from: FROM, to: ROLL + DAY},
            {name: 'BTC-28JUN24', from: ROLL - DAY, to: TO},
        ]);
    });

    test('a range inside one stretch needs one contract; a roll at the start is already behind', () => {
        const one = datedPlan(FROM, FROM + 5 * DAY);
        expect(one.rolls).toEqual([]);
        expect(one.contracts).toEqual([{name: 'BTC-29MAR24', from: FROM, to: FROM + 5 * DAY}]);
        const start = datedPlan(ROLL, ROLL + 5 * DAY);
        expect(start.initial).toBe('BTC-28JUN24');
        expect(start.rolls).toEqual([]);
    });

    test('windows never run outside the range and bad times are refused', () => {
        const plan = datedPlan(ROLL - 2 * 3600000, ROLL + 3600000);
        expect(plan.contracts[0].to).toBe(ROLL + 3600000);
        expect(plan.contracts[1].from).toBe(ROLL - 2 * 3600000);
        expect(() => datedPlan(TO, FROM)).toThrow(/toMs must be after fromMs/);
        expect(() => datedPlan('x', TO)).toThrow(/fromMs must be epoch milliseconds/);
        expect(() => datedPlan(FROM, NaN)).toThrow(/toMs must be epoch milliseconds/);
    });

    test('the manifest path is the fetcher\'s', () => {
        expect(contractManifestPath('r', 'BTC-29MAR24')).toBe(path.join('r', 'BTC-29MAR24', '1', 'manifest.json'));
    });
});

describe('fetcher --dated', () => {
    test('parseArgs turns a research range into one fetch per contract, each with its own window', () => {
        const o = parseArgs(['--dated', '--from', '2024-03-01', '--to', '2024-04-03']);
        expect(o.dated).toBe(true);
        expect(o.instruments).toEqual(['BTC-29MAR24', 'BTC-28JUN24']);
        expect(o.windows['BTC-28JUN24']).toEqual({from: ROLL - DAY, to: TO});
        expect(o.resolution).toBe('1');
    });

    test('--dated needs a range, 1-minute bars, and no instrument or output flags', () => {
        const base = ['--dated', '--from', '2024-03-01', '--to', '2024-04-03'];
        expect(() => parseArgs(['--dated', '--from', '2024-03-01'])).toThrow(/needs --from and --to/);
        expect(() => parseArgs(['--dated', '--to', '2024-03-01'])).toThrow(/needs --from and --to/);
        expect(() => parseArgs([...base, '--resolution', '60'])).toThrow(/1-minute candles only/);
        expect(() => parseArgs([...base, '--instrument', 'BTC-26DEC25'])).toThrow(/cannot be combined/);
        expect(() => parseArgs([...base, '--out', 'x'])).toThrow(/cannot be combined/);
    });

    test('--dated refuses the holdout before any fetch', () => {
        const argv = ['--dated', '--from', '2025-11-01', '--to', '2026-01-01'];
        expect(() => parseArgs(argv)).toThrow(HoldoutError);
        // the day the holdout starts is excluded; the last research minute is allowed
        expect(() => parseArgs(['--dated', '--from', '2025-11-01', '--to', '2025-12-01'])).not.toThrow();
    });

    test('writes a folder per contract, with its facts from the rule, and never asks the instrument API', async () => {
        const api = fakeApi();
        const results = await fetchDated(api);
        expect(results.map((r) => r.instrument.instrument_name)).toEqual(['BTC-29MAR24', 'BTC-28JUN24']);
        expect(api.calls.every((c) => c.method === 'get_tradingview_chart_data')).toBe(true);
        const m = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'deribit', 'BTC-28JUN24', '1', 'manifest.json')));
        expect(m).toMatchObject({instrument: 'BTC-28JUN24', resolution: '1'});
        expect(m.first_bar_ms).toBe(ROLL - DAY);
        const info = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'deribit', 'BTC-28JUN24', 'instrument.json')));
        expect(info).toMatchObject({inverse: true, tick_size: 2.5, contract_size: 10,
            expiry_ms: at('2024-06-28T08:00:00Z')});
        expect(info.fetched_at).toBeUndefined();
        expect(fs.existsSync(path.join(tmp, 'data', 'deribit', 'BTC-28JUN24', 'funding.csv'))).toBe(false);
    });
});

describe('a contract listed late', () => {
    test('the fetch counts the unlisted minutes as gaps and the series still builds', async () => {
        // BTC-28JUN24 has candles only from the roll minute on, so the reference minute before it is missing
        const api = fakeApi({listed: (name, t) => name === 'BTC-29MAR24' || t >= ROLL - 30 * MIN});
        await fetchDated(api);
        const root = path.join(tmp, 'data', 'deribit');
        const m = JSON.parse(fs.readFileSync(contractManifestPath(root, 'BTC-28JUN24')));
        expect(m.summary.gaps).toBeGreaterThan(1000);
        const s = loadDatedSeries({root, from: FROM, to: TO});
        expect(s.rolls[0].refTimeMs).toBe(ROLL - MIN);
        expect(() => loadDatedSeries({root, from: FROM, to: TO, maxLookbackBars: 1})).not.toThrow();
    });

    test('a contract with no candle near the roll is refused', async () => {
        const api = fakeApi({listed: (name, t) => name === 'BTC-29MAR24' || t >= ROLL + 3 * 3600000});
        await fetchDated(api);
        expect(() => loadDatedSeries({root: path.join(tmp, 'data', 'deribit'), from: FROM, to: TO}))
            .toThrow(expect.objectContaining({code: 'NO_REFERENCE'}));
    });
});

describe('a series that does not cover its range is refused', () => {
    const root = () => path.join(tmp, 'data', 'deribit');

    test('data that stops before the end of the range', async () => {
        await fetchDated(fakeApi());
        const later = at('2024-04-20T00:00:00Z');
        expect(() => loadDatedSeries({root: root(), from: FROM, to: later}))
            .toThrow(expect.objectContaining({code: 'SHORT_SERIES',
                message: expect.stringMatching(/re-run: npm run fetch/)}));
        // a gap of less than a day at the end is tolerated
        expect(() => loadDatedSeries({root: root(), from: FROM, to: TO + SHORT_TOLERANCE_MS - MIN})).not.toThrow();
    });

    test('the held contract has no data up to its roll', async () => {
        await fetchDated(fakeApi({listed: (name, t) => name !== 'BTC-29MAR24' || t < ROLL - 2 * DAY}));
        expect(() => loadDatedSeries({root: root(), from: FROM, to: TO}))
            .toThrow(expect.objectContaining({code: 'SHORT_SERIES',
                message: expect.stringMatching(/BTC-29MAR24 has no data/)}));
    });

    test('a range with no bar at all', () => {
        const empty = {length: 0, time: new Float64Array(0), open: new Float64Array(0), high: new Float64Array(0),
            low: new Float64Array(0), close: new Float64Array(0), volume: new Float64Array(0)};
        expect(() => loadDatedSeries({root: tmp, from: FROM, to: FROM + DAY, loadBarsImpl: () => empty}))
            .toThrow(expect.objectContaining({code: 'SHORT_SERIES', message: expect.stringMatching(/ends at no bar/)}));
    });
});

describe('fetcher: a contract with no candles', () => {
    test('fails with the name instead of writing an empty contract', async () => {
        const api = fakeApi({listed: (name) => name === 'BTC-29MAR24'});
        await expect(fetchDated(api)).rejects.toThrow(/no candles for BTC-28JUN24: check the name/);
    });
});

describe('loadDatedSeries on fetched fixtures', () => {
    test('builds the continuous series, keeps raw prices for fills and joins without a jump', async () => {
        await fetchDated(fakeApi());
        const root = path.join(tmp, 'data', 'deribit');
        const s = loadDatedSeries({root, from: FROM, to: TO});
        expect(s.length).toBe((TO - FROM) / MIN);
        expect(s.contracts).toEqual(['BTC-29MAR24', 'BTC-28JUN24']);
        const i = Array.from(s.time).indexOf(ROLL);
        expect(s.contract[i - 1]).toBe(0);
        expect(s.contract[i]).toBe(1);
        // the new contract is 50 above the old one at the same minute, so the offset is -50
        expect(s.rolls[0].gap).toBeCloseTo(-50, 6);
        expect(s.offset[i]).toBeCloseTo(-50, 6);
        expect(s.rawClose[i]).toBeCloseTo(price('BTC-28JUN24', ROLL) + 1, 6);
        // continuity: the adjusted step across the join is just one minute of the ramp
        expect(s.close[i] - s.close[i - 1]).toBeCloseTo(0.1, 6);
        expect(s.plan.rolls).toHaveLength(1);
    });

    test('a range that touches the holdout throws before any file is opened', () => {
        const loadBarsImpl = jest.fn();
        expect(() => loadDatedSeries({root: tmp, from: at('2025-11-20T00:00:00Z'), to: at('2025-12-02T00:00:00Z'),
            loadBarsImpl})).toThrow(HoldoutError);
        expect(loadBarsImpl).not.toHaveBeenCalled();
    });

    test('a contract that is missing on disk fails loudly', () => {
        expect(() => loadDatedSeries({root: tmp, from: FROM, to: TO})).toThrow(/Cannot read manifest/);
    });
});
