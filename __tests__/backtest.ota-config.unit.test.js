/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The `ota` parameters in the backtest run config (issue #445). A config that does not set them gives the config hash
 * and parameter hash it gave before the keys existed, byte for byte; a set key is checked by the rules of the engine's
 * start-up, written last in the normalised config, passed to the engine and recorded in the trial record. The pins
 * below were computed before the keys were accepted (BASE is the slow-trend pin's config).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {normaliseConfig, runFromConfig, engineParams, RUN_CONFIG_KEYS} = require('../scripts/backtest/run');
const {hashJson} = require('../src/backtest/runner');
const {createParams, assertScoringRules} = require('../src/engine/params');

const PINNED_CONFIG_HASH = '2a6c367bda945122f9a0c36ce861560ba3c3f354e27e0792efffc56e06f23c04';
const PINNED_PARAM_HASH = '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558';
const OTA_KEYS = ['otaLimitMinScore', 'otaConfirmMinScore', 'otaTimeMaxBars', 'otaProfitFullR', 'otaProfitPartR',
    'otaStackGapFraction'];

const BASE = Object.freeze({
    family: 'zone-baseline',
    purpose: 'pin',
    instrument: 'BTC-PERPETUAL',
    data: {manifest: 'data/deribit/BTC-PERPETUAL/1/manifest.json'},
    from: '2019-05-01',
    to: '2025-12-01',
    startingEquityBTC: 1,
});
const OTA = Object.freeze(Object.assign({}, BASE, {scoreMode: 'ota'}));
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

let dir;
let counter = 0;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ota-config-'));
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

/** The started trial record of a run (the manifest lists no data, so the replay fails once the record is written). */
async function started(raw) {
    counter++;
    const manifest = path.join(dir, `manifest-${counter}.json`);
    fs.writeFileSync(manifest, JSON.stringify({files: {}}));
    const config = normaliseConfig(Object.assign({}, raw, {data: {manifest: manifest}}));
    const trialsDir = path.join(dir, `trials-${counter}`);
    await expect(runFromConfig(config, {out: path.join(dir, `runs-${counter}`), runId: `r${counter}`,
        trial: {family: raw.family, purpose: raw.purpose, writer: 'w', trialsDir: trialsDir, git: CLEAN},
        now: () => new Date(Date.UTC(2026, 11, 8, 12, 0, counter))})).rejects.toThrow();
    const lines = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').split('\n').filter(l => l !== '');
    return JSON.parse(lines[0]);
}

describe('no ota key set: nothing recorded changes', () => {
    test('a threshold config keeps its pinned config hash and parameter hash', async () => {
        const config = normaliseConfig(BASE);
        expect(hashJson(config)).toBe(PINNED_CONFIG_HASH);
        for (const key of OTA_KEYS) {
            expect(config).not.toHaveProperty(key);
            expect(engineParams(config)).not.toHaveProperty(key);
        }
        expect((await started(BASE)).param_hash).toBe(PINNED_PARAM_HASH);
    });

    test('an ota config without the keys carries none of them, in the config or the engine parameters', async () => {
        const config = normaliseConfig(OTA);
        expect(Object.keys(config).filter((k) => k.startsWith('ota'))).toEqual([]);
        expect(Object.keys(engineParams(config)).filter((k) => k.startsWith('ota'))).toEqual([]);
        const rec = await started(OTA);
        expect(Object.keys(rec.params).filter((k) => k.startsWith('ota'))).toEqual([]);
        // Only the score mode differs from the threshold pin
        expect(hashJson(config)).not.toBe(PINNED_CONFIG_HASH);
    });

    test('every key is a run-config key', () => {
        for (const key of OTA_KEYS) {
            expect(RUN_CONFIG_KEYS).toContain(key);
        }
    });
});

describe('ota keys set under scoreMode ota', () => {
    const SET = {otaLimitMinScore: 10, otaConfirmMinScore: 8.5, otaTimeMaxBars: 4, otaProfitFullR: 4,
        otaProfitPartR: 2.5, otaStackGapFraction: 0.25};

    test('each key is written last, passed to the engine and moves the hashes', async () => {
        const config = normaliseConfig(Object.assign({}, OTA, SET));
        expect(Object.keys(config).slice(-OTA_KEYS.length)).toEqual(OTA_KEYS);
        expect(engineParams(config)).toMatchObject(SET);
        expect(hashJson(config)).not.toBe(hashJson(normaliseConfig(OTA)));
        const rec = await started(Object.assign({}, OTA, SET));
        expect(rec.params).toMatchObject(SET);
        expect(rec.param_hash).not.toBe((await started(OTA)).param_hash);
    });

    test('only the keys that are set are written; a value equal to its default is still a recorded choice', () => {
        const config = normaliseConfig(Object.assign({}, OTA, {otaTimeMaxBars: 6}));
        expect(Object.keys(config).filter((k) => k.startsWith('ota'))).toEqual(['otaTimeMaxBars']);
        expect(engineParams(config).otaTimeMaxBars).toBe(6);
    });

    test('the engine accepts what the config accepts (the same checks run at start-up)', () => {
        const config = normaliseConfig(Object.assign({}, OTA, SET));
        expect(() => assertScoringRules(createParams(engineParams(config)), true)).not.toThrow();
    });
});

describe('ota keys are refused as the engine start-up refuses them', () => {
    test.each([
        [{otaLimitMinScore: 8}, /otaLimitMinScore must be above otaConfirmMinScore/],
        [{otaLimitMinScore: 11}, /otaLimitMinScore must be above otaConfirmMinScore/],
        [{otaConfirmMinScore: -1}, /otaLimitMinScore must be above otaConfirmMinScore/],
        [{otaConfirmMinScore: '8'}, /otaLimitMinScore must be above otaConfirmMinScore/],
        [{otaTimeMaxBars: 0}, /otaTimeMaxBars must be a whole number/],
        [{otaTimeMaxBars: 2.5}, /otaTimeMaxBars must be a whole number/],
        [{otaProfitFullR: 2}, /otaProfitFullR must be above otaProfitPartR/],
        [{otaProfitPartR: 0}, /otaProfitFullR must be above otaProfitPartR/],
        [{otaStackGapFraction: -0.1}, /otaStackGapFraction must be 0 or more/],
        [{otaStackGapFraction: 'wide'}, /otaStackGapFraction must be 0 or more/],
        [{otaStackGapFraction: null}, /otaStackGapFraction must be 0 or more/],
        [{otaStackGapFraction: NaN}, /otaStackGapFraction must be 0 or more/],
    ])('%j', (extra, message) => {
        expect(() => normaliseConfig(Object.assign({}, OTA, extra))).toThrow(message);
    });

    test('0 is a valid stack gap', () => {
        expect(normaliseConfig(Object.assign({}, OTA, {otaStackGapFraction: 0})).otaStackGapFraction).toBe(0);
    });

    test.each(OTA_KEYS)('%s is refused outside scoreMode ota and under the benchmarks', (key) => {
        expect(() => normaliseConfig(Object.assign({}, BASE, {[key]: 1})))
            .toThrow(`Config ${key} needs scoreMode 'ota'`);
        expect(() => normaliseConfig(Object.assign({}, BASE, {scoreMode: 'seiden', [key]: 1})))
            .toThrow(`Config ${key} needs scoreMode 'ota'`);
        expect(() => normaliseConfig(Object.assign({}, BASE, {strategy: 'tsmom', [key]: 1})))
            .toThrow(`Config ${key} applies to the zones strategy only`);
    });
});

describe('the engine start-up refuses a bad otaStackGapFraction at once (it used to throw on first use)', () => {
    test.each([-1, NaN, 'x', null, Infinity])('%p', (bad) => {
        const params = createParams({scoreMode: 'ota', otaStackGapFraction: bad});
        expect(() => assertScoringRules(params, false)).toThrow(/otaStackGapFraction must be 0 or more/);
        const StrategyEngine = require('../src/engine/strategyengine');
        expect(() => new StrategyEngine({scoreMode: 'ota', otaStackGapFraction: bad}))
            .toThrow(/otaStackGapFraction must be 0 or more/);
    });

    test('unset, 0 and a positive value start; other score modes ignore the key', () => {
        for (const good of [undefined, 0, 0.5, 3]) {
            expect(() => assertScoringRules(createParams({scoreMode: 'ota', otaStackGapFraction: good}), false))
                .not.toThrow();
        }
        expect(() => assertScoringRules(createParams({scoreMode: 'threshold', otaStackGapFraction: -1}), false))
            .not.toThrow();
    });
});
