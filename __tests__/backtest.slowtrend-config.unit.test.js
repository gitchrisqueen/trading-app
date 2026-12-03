/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The slow-trend gate in the backtest command (variant V02, docs/variant-slow-trend.md). Off by default: a config
 * without the key, or with "off", gives master's normalised config, config hash and parameter hash, byte for byte.
 * The pins below were computed on master at 3180696, without the gate (re-measured after each merge of master).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {normaliseConfig, runFromConfig, engineParams} = require('../scripts/backtest/run');
const {hashJson} = require('../src/backtest/runner');

// Master at 3180696: hashJson(normaliseConfig(BASE)) and the started record's param_hash for BASE
const PINNED_CONFIG_HASH = '2a6c367bda945122f9a0c36ce861560ba3c3f354e27e0792efffc56e06f23c04';
const PINNED_PARAM_HASH = '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558';

const BASE = Object.freeze({
    family: 'zone-baseline',
    purpose: 'pin',
    instrument: 'BTC-PERPETUAL',
    data: {manifest: 'data/deribit/BTC-PERPETUAL/1/manifest.json'},
    from: '2019-05-01',
    to: '2025-12-01',
    startingEquityBTC: 1,
});
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

let dir;
let counter = 0;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slowtrend-config-'));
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
        now: () => new Date(Date.UTC(2026, 11, 3, 12, 0, counter))})).rejects.toThrow();
    const lines = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').split('\n').filter(l => l !== '');
    return JSON.parse(lines[0]);
}

describe('slowTrendGate off is master, byte for byte', () => {
    test('a config without the key has master\'s config hash and parameter hash', async () => {
        expect(hashJson(normaliseConfig(BASE))).toBe(PINNED_CONFIG_HASH);
        const rec = await started(BASE);
        expect(rec.param_hash).toBe(PINNED_PARAM_HASH);
    });
});

describe('slowTrendGate in a config', () => {
    test('"off" normalises to exactly the config without the key', () => {
        const off = normaliseConfig(Object.assign({slowTrendGate: 'off'}, BASE));
        expect(off).toEqual(normaliseConfig(BASE));
        expect(hashJson(off)).toBe(PINNED_CONFIG_HASH);
        expect(off).not.toHaveProperty('slowTrendGate');
        expect(engineParams(off)).not.toHaveProperty('slowTrendGate');
    });

    test('"on" is written last in the config and passed to the engine', () => {
        const on = normaliseConfig(Object.assign({slowTrendGate: 'on'}, BASE));
        expect(Object.keys(on).pop()).toBe('slowTrendGate');
        expect(on.slowTrendGate).toBe('on');
        expect(engineParams(on).slowTrendGate).toBe('on');
        expect(hashJson(on)).not.toBe(PINNED_CONFIG_HASH);
    });

    test('the trial record of a gate-on run holds the setting, and its parameter hash differs', async () => {
        const rec = await started(Object.assign({}, BASE, {family: 'v02-slow-trend', slowTrendGate: 'on'}));
        expect(rec.params.slowTrendGate).toBe('on');
        expect(rec.param_hash).not.toBe(PINNED_PARAM_HASH);
        const off = await started(Object.assign({}, BASE, {slowTrendGate: 'off'}));
        expect(off.param_hash).toBe(PINNED_PARAM_HASH);
        expect(off.params).not.toHaveProperty('slowTrendGate');
    });

    test('an unknown value, a preset without a daily bar, and the tsmom strategy are refused', () => {
        expect(() => normaliseConfig(Object.assign({slowTrendGate: 'yes'}, BASE)))
            .toThrow('Config slowTrendGate must be one of off, on');
        expect(() => normaliseConfig(Object.assign({slowTrendGate: 'on', timeframes: 'hourly'}, BASE)))
            .toThrow("Config slowTrendGate 'on' reads the daily bar");
        expect(normaliseConfig(Object.assign({slowTrendGate: 'off', timeframes: 'hourly'}, BASE)))
            .not.toHaveProperty('slowTrendGate');
        expect(() => normaliseConfig(Object.assign({slowTrendGate: 'on', strategy: 'tsmom'}, BASE)))
            .toThrow('Config slowTrendGate applies to the zones strategy only');
    });
});
