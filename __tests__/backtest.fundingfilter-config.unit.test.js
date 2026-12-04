/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The funding-decile filter (variant V04, docs/variant-funding-decile.md) in the backtest command and the replay.
 * Off by default: a config without the key, or with "off", gives master's normalised config, config hash and
 * parameter hash, byte for byte (pinned on master at 9c96984). On: the setting reaches the engine and the trial
 * record, the funding rows reach the engine as data through the runner after the holdout guard, and a replay with
 * later funding rows and bars changed decides the same up to the change.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {normaliseConfig, runFromConfig, engineParams} = require('../scripts/backtest/run');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {HEADER} = require('../src/backtest/fundinghistory');
const holdout = require('../src/backtest/holdout');
const ff = require('../src/engine/fundingfilter');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {syntheticReplay} = require('./fixtures/replay-synthetic');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

// Master at 9c96984: hashJson(normaliseConfig(BASE)) and the started record's param_hash for BASE
const PINNED_CONFIG_HASH = '2a6c367bda945122f9a0c36ce861560ba3c3f354e27e0792efffc56e06f23c04';
const PINNED_PARAM_HASH = '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558';

const HOUR = 3600000;
const BASE = Object.freeze({
    family: 'zone-baseline',
    purpose: 'pin',
    instrument: 'BTC-PERPETUAL',
    data: {manifest: 'data/deribit/BTC-PERPETUAL/1/manifest.json'},
    from: '2019-05-01',
    to: '2025-12-01',
    startingEquityBTC: 1,
});
const FUNDING = 'data/deribit/BTC-PERPETUAL/funding.csv';
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
// Risk limits at their widest (as in the replay-equivalence test), so none trips and only the filter acts
const WIDE_LIMITS = Object.freeze({maxDailyLossPct: 0.2, maxDrawdownPct: 0.5, lossStreakLimit: 100});

let dir;
let counter = 0;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundingfilter-config-'));
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

/**
 * The started trial record of a run. The manifest lists no data, so the replay fails at once; the started record,
 * written before any data is read, holds the hashes.
 */
async function started(raw) {
    counter++;
    const manifest = path.join(dir, `manifest-${counter}.json`);
    fs.writeFileSync(manifest, JSON.stringify({files: {}}));
    const config = normaliseConfig(Object.assign({}, raw, {data: {manifest: manifest}}));
    const trialsDir = path.join(dir, `trials-${counter}`);
    await expect(runFromConfig(config, {out: path.join(dir, `runs-${counter}`), runId: `r${counter}`,
        trial: {family: raw.family, purpose: raw.purpose, writer: 'w', trialsDir: trialsDir, git: CLEAN},
        now: () => new Date(Date.UTC(2026, 11, 3, 12, 0, counter % 60))})).rejects.toThrow();
    const lines = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').split('\n').filter(l => l !== '');
    return JSON.parse(lines[0]);
}

/** Hourly funding rows from `from` (exclusive) to `to` (inclusive); interest_1h = rate(time_ms). */
function fundingRows(from, to, rate) {
    const rows = [];
    for (let t = from - (from % HOUR) + HOUR; t <= to; t += HOUR) {
        rows.push({time_ms: t, interest_1h: rate(t), interest_8h: 0});
    }
    return rows;
}

function writeFundingFile(name, rows) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, [HEADER].concat(rows.map((r) => `${r.time_ms},${8 * r.interest_1h},${r.interest_1h},` +
        '20000,20000')).join('\n') + '\n');
    return file;
}

describe('fundingFilter off is master, byte for byte', () => {
    test('a config without the key has master\'s config hash and parameter hash', async () => {
        expect(hashJson(normaliseConfig(BASE))).toBe(PINNED_CONFIG_HASH);
        const rec = await started(BASE);
        expect(rec.param_hash).toBe(PINNED_PARAM_HASH);
        expect(rec.params).not.toHaveProperty('fundingFilter');
    });

    test('"off" normalises to exactly the config without the key, with or without fundingHistory', async () => {
        const off = normaliseConfig(Object.assign({fundingFilter: 'off'}, BASE));
        expect(off).toEqual(normaliseConfig(BASE));
        expect(hashJson(off)).toBe(PINNED_CONFIG_HASH);
        expect(off).not.toHaveProperty('fundingFilter');
        expect(engineParams(off)).not.toHaveProperty('fundingFilter');
        expect(normaliseConfig(Object.assign({fundingFilter: 'off', fundingHistory: FUNDING}, BASE)))
            .toEqual(normaliseConfig(Object.assign({fundingHistory: FUNDING}, BASE)));
        const rec = await started(Object.assign({fundingFilter: 'off'}, BASE));
        expect(rec.param_hash).toBe(PINNED_PARAM_HASH);
    });
});

describe('fundingFilter in a config', () => {
    test('"on" is written last in the config and passed to the engine', () => {
        const on = normaliseConfig(Object.assign({fundingFilter: 'on', fundingHistory: FUNDING}, BASE));
        expect(Object.keys(on).pop()).toBe('fundingFilter');
        expect(on.fundingFilter).toBe('on');
        expect(engineParams(on).fundingFilter).toBe('on');
        expect(hashJson(on)).not.toBe(hashJson(normaliseConfig(Object.assign({fundingHistory: FUNDING}, BASE))));
    });

    test('the trial record of a filter-on run holds the setting, and its parameter hash differs', async () => {
        const file = writeFundingFile('record-funding.csv', fundingRows(0, 3 * HOUR, () => 0));
        const on = await started(Object.assign({}, BASE, {family: 'v04-funding-decile', fundingFilter: 'on',
            fundingHistory: file}));
        expect(on.params.fundingFilter).toBe('on');
        expect(on.param_hash).not.toBe(PINNED_PARAM_HASH);
        const off = await started(Object.assign({}, BASE, {fundingHistory: file}));
        expect(off.param_hash).toBe(PINNED_PARAM_HASH);
        expect(off.params).not.toHaveProperty('fundingFilter');
    });

    test('an unknown value, no fundingHistory, and the tsmom and carry strategies are refused', () => {
        expect(() => normaliseConfig(Object.assign({fundingFilter: 'yes'}, BASE)))
            .toThrow('Config fundingFilter must be one of off, on');
        expect(() => normaliseConfig(Object.assign({fundingFilter: 'on'}, BASE)))
            .toThrow("Config fundingFilter 'on' needs fundingHistory");
        expect(() => normaliseConfig(Object.assign({fundingFilter: 'on', fundingHistory: FUNDING,
            strategy: 'tsmom'}, BASE))).toThrow('Config fundingFilter applies to the zones strategy only');
        expect(() => normaliseConfig(Object.assign({fundingFilter: 'on', fundingHistory: FUNDING,
            strategy: 'carry'}, BASE))).toThrow('Config fundingFilter applies to the zones strategy only');
        // V03's break-and-retest mode takes no reversal entry, so the filter would never act there
        expect(() => normaliseConfig(Object.assign({fundingFilter: 'on', fundingHistory: FUNDING,
            zoneTradeMode: 'break_retest'}, BASE))).toThrow("applies to the reversal zone entries");
        expect(normaliseConfig(Object.assign({fundingFilter: 'on', fundingHistory: FUNDING,
            zoneTradeMode: 'reversal'}, BASE)).fundingFilter).toBe('on');
    });
});

describe('a filter-on run of the backtest command', () => {
    // The scenario of the end-to-end test: a demand zone leads to one queued buy (entry 101), filled, target hit
    let s;
    let manifestPath;

    beforeAll(() => {
        s = scenario();
        const bars = [warmupSentinel(s.replayFrom)].concat(s.bars);
        const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
            .join('\n') + '\n';
        fs.writeFileSync(path.join(dir, 'scenario.csv'), csv);
        manifestPath = path.join(dir, 'scenario-manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify({resolution: '1', files: {'scenario.csv': {rows: bars.length,
            sha256: sha256(csv), from_ms: bars[0].time, to_ms: bars[bars.length - 1].time}}}));
    });

    const config = (extra) => normaliseConfig(Object.assign({instrument: 'BTC-PERPETUAL',
        data: {manifest: manifestPath}, from: new Date(s.replayFrom).toISOString(),
        to: new Date(s.end).toISOString(), timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquityBTC: 1, contextRules: 'legacy'},
    ZONE_LINE_EXITS, extra));

    async function run(name, extra) {
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        try {
            const {dir: runDir, manifest} = await runFromConfig(config(extra), {out: path.join(dir, 'runs'),
                runId: name, report: false, trial: {family: 'v04-funding-decile', purpose: 'unit test', writer: 'w',
                    trialsDir: path.join(dir, 'trials-e2e'), git: CLEAN}});
            const decisions = JSON.parse(fs.readFileSync(path.join(runDir, 'decisions.json'), 'utf8'));
            return {manifest, decisions};
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
    }

    test('hot funding blocks the buy; flat funding gives the filter-off ledger; the rows pass the guard', async () => {
        const from = ff.fundingFrom(s.replayFrom);
        const end = s.end + HOUR;
        // Flat funding: every measure tied, none below, so nothing is in the top decile
        const flat = writeFundingFile('flat.csv', fundingRows(from - HOUR, end, () => 0.00001));
        // Hot funding over the whole replay, flat for the year before it
        const hot = writeFundingFile('hot.csv', fundingRows(from - HOUR, end, (t) =>
            (t > s.replayFrom - 8 * HOUR ? 0.001 : 0.00001)));
        const guard = jest.spyOn(holdout, 'assertRangeAllowed');
        let off;
        let cold;
        let blocked;
        try {
            off = await run('off', {fundingHistory: flat});
            cold = await run('on-flat', {fundingHistory: flat, fundingFilter: 'on'});
            // The look-back load went through the holdout guard, from the window's start
            expect(guard).toHaveBeenCalledWith(expect.objectContaining({from: from, to: s.end}), expect.anything());
            blocked = await run('on-hot', {fundingHistory: hot, fundingFilter: 'on'});
        } finally {
            guard.mockRestore();
        }
        expect(off.manifest.data.funding).not.toHaveProperty('filter_rows');
        expect(cold.manifest.ledger_sha256).toBe(off.manifest.ledger_sha256);
        expect(cold.manifest.requests_sha256).toBe(off.manifest.requests_sha256);
        expect(cold.manifest.data.funding).toMatchObject({filter_from: new Date(from).toISOString()});
        expect(cold.manifest.data.funding.filter_rows).toBeGreaterThan(ff.MIN_MEASURES);
        expect(off.decisions.length).toBeGreaterThan(0);
        expect(off.decisions.some((d) => d.direction === 'buy')).toBe(true);
        expect(cold.decisions.every((d) => d.blocked === null && d.fundingFilter.topDecile === false)).toBe(true);
        // Hot: no buy is queued or placed; each blocked buy is recorded once, with uid null
        expect(blocked.decisions.filter((d) => d.uid !== null && d.direction === 'buy')).toEqual([]);
        const records = blocked.decisions.filter((d) => d.uid === null);
        expect(records.length).toBeGreaterThan(0);
        expect(records.every((d) => d.direction === 'buy' && d.blocked === ff.REASON && d.fundingFilter.topDecile))
            .toBe(true);
        expect(new Set(records.map((d) => d.blockedUid)).size).toBe(records.length);
        expect(blocked.manifest.summary.fills).toBe(0);
    }, 60000);
});

describe('replay with the filter on (synthetic seeded replay)', () => {
    const s = syntheticReplay();
    const MID = s.replayFrom + 2 * 24 * HOUR;
    const LEGACY_SCORING = Object.assign({freshnessRules: 'legacy', scoringRules: 'legacy'}, WIDE_LIMITS);
    // A quiet year of funding, then 12-hour stretches of high and of negative funding during the replay: some
    // decisions in the top decile, some not
    const rate = (t) => (t <= s.replayFrom ? 0.00001 * Math.sin(t / HOUR / 5) :
        (Math.floor((t - s.replayFrom) / (12 * HOUR)) % 2 === 0 ? 0.001 : -0.001));
    const ROWS = fundingRows(ff.fundingFrom(s.replayFrom) - HOUR, s.replayFrom + 5 * 24 * HOUR, rate);

    async function replay(params, rows, replayTo, store = s.store) {
        const connector = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
            store: store});
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        try {
            return await runBacktest(Object.assign({connector: connector, timeframes: s.timeframes,
                params: Object.assign({}, LEGACY_SCORING, params), replayTo: replayTo},
            rows ? {fundingRows: rows} : {}));
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
    }

    let off;
    let on;
    beforeAll(async () => {
        off = await replay({}, null);
        on = await replay({fundingFilter: 'on'}, ROWS);
    }, 120000);

    test('off with funding rows given is the replay without them', async () => {
        const offRows = await replay({}, ROWS);
        expect(offRows.ledgerHash).toBe(off.ledgerHash);
        expect(hashJson(offRows.requests)).toBe(hashJson(off.requests));
        expect(offRows.decisions).toEqual(off.decisions);
    }, 60000);

    test('on blocks buys in the top decile only, and lets other brackets through', () => {
        const blocked = on.decisions.filter((d) => d.uid === null);
        const queued = on.decisions.filter((d) => d.uid !== null);
        expect(blocked.length).toBeGreaterThan(0);
        expect(queued.length).toBeGreaterThan(0);
        expect(blocked.every((d) => d.direction === 'buy' && d.fundingFilter.topDecile === true)).toBe(true);
        expect(queued.every((d) => d.blocked === null && !(d.direction === 'buy' && d.fundingFilter.topDecile)))
            .toBe(true);
        expect(queued.some((d) => d.fundingFilter.topDecile === false)).toBe(true);
        expect(on.ledgerHash).not.toBe(off.ledgerHash);
    });

    test('no lookahead: later funding rows and later bars change no decision or order before them', async () => {
        // A shorter replay that ends at MID, and a full one whose funding after MID is replaced
        const short = await replay({fundingFilter: 'on'}, ROWS, MID);
        const changed = ROWS.map((r) => (r.time_ms > MID ? Object.assign({}, r, {interest_1h: -r.interest_1h + 0.01})
            : r));
        const full = await replay({fundingFilter: 'on'}, changed);
        const before = (list) => list.filter((x) => x.time < MID);
        expect(before(short.decisions).length).toBeGreaterThan(0);
        expect(before(full.decisions)).toEqual(before(short.decisions));
        expect(before(full.requests)).toEqual(before(short.requests));
        expect(before(on.decisions)).toEqual(before(short.decisions));
    }, 120000);
});
