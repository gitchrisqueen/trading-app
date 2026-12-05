/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The reproduction check of the carry paper forward test (section 5.1 of docs/go-no-go/forward-test-carry-testnet.md),
 * run by `scripts/forward/carry-evaluate.js --reproduce`. It runs the frozen G2 carry config (`g2-carry.run.json`, all
 * its keys unchanged) on the research period, from the data the config names, and compares:
 *   - the fills with the committed `fills.json` of the go/no-go run, field for field;
 *   - the hedged-day series with the committed `judged-daily.json`, point for point.
 * The ledger sha256 and the data hashes are reported, not required. It makes no network call and writes no trial: the
 * run is the backtest's `replay`, which needs none, into a temporary folder that is removed at the end. The research
 * period lies before the holdout, so the guard's `research` purpose allows every read.
 *
 * The committed run is found by the config's hash (the committed manifest's `config_sha256`), so no run id is named
 * here. The run replays about 5.5 years of 1-minute bars and holds the whole simulated ledger in memory: start it with
 * `node --max-old-space-size=12000` (the doc's ceiling). The hand run of 2026-12-05 took about 37 seconds.
 * Run it from the repository root: the config's data paths are relative to it.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const run = require('../backtest/run');
const {hashJson} = require('../../src/backtest/runner');
const holdout = require('../../src/backtest/holdout');
const {loadBars} = require('../../src/backtest/barstore');
const {equityPoints} = require('../../src/backtest/riskmetrics');
const {resolveSpec} = require('../../src/backtest/report');
const {dayOffsetMs} = require('../../src/backtest/baselines');
const RB = require('../../src/backtest/riskbar');
const repro = require('../../src/forward/reproduce');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CONFIG_FILE = path.join(REPO_ROOT, 'backtests', 'go-no-go', 'g2-carry.run.json');
const RUNS_DIR = path.join(REPO_ROOT, 'docs', 'reports', '2026-12-05-go-no-go-results', 'outputs', 'runs');

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The committed run folder whose manifest holds this config's hash. Exactly one must. */
function findCommittedRun(runsDir, configHash) {
    const found = fs.readdirSync(runsDir).filter((name) => {
        const manifest = path.join(runsDir, name, 'manifest.json');
        return fs.existsSync(manifest) && readJson(manifest).config_sha256 === configHash;
    });
    if (found.length !== 1) {
        throw new Error(`${found.length} committed runs hold the config hash ${configHash}; exactly one must`);
    }
    return path.join(runsDir, found[0]);
}

/**
 * Run the check. `options` (tests only): `config` (a raw run config), `runsDir`, `evalDir`.
 * @returns {Promise<{ok: boolean, lines: string[], fills: Object, series: Object, ledgerSha256: Object,
 *          actual: {fills: Array, series: Array}}>} `fills` and `series` are the comparisons, `actual` the rows
 */
async function reproduce(options = {}) {
    const raw = options.config || readJson(CONFIG_FILE);
    const config = run.normaliseConfig(raw);
    const configHash = hashJson(config);
    const missing = [config.data.manifest, config.fundingHistory].filter((file) => !fs.existsSync(file));
    if (missing.length) {
        throw new Error('the research data are missing: run from the repository root and fetch them first ' +
            '(npm run fetch:deribit -- --instrument BTC-PERPETUAL --to 2025-12-01; section 6 of the doc)');
    }
    const committedDir = findCommittedRun(options.runsDir || RUNS_DIR, configHash);
    const committed = {manifest: readJson(path.join(committedDir, 'manifest.json')),
        fills: readJson(path.join(committedDir, 'fills.json')), judged: readJson(path.join(committedDir,
            'judged-daily.json'))};
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-reproduce-'));
    try {
        const replayed = await run.replay(config, configHash, 'reproduction', dir, {connector: null, replayed: 0},
            {log: () => {}, evalDir: options.evalDir, trialInfo: null, git: {commit: null, dirty: null}});
        const ledger = replayed.result.ledger;
        // The committed fills.json holds the run ledger's `fill` events
        const fills = JSON.parse(JSON.stringify(ledger.filter((e) => e.type === 'fill')));
        const window = {from_ms: Date.parse(config.from), to_ms: Date.parse(config.to)};
        holdout.assertRangeAllowed({from: window.from_ms, to: window.to_ms, purpose: 'research'},
            {evalDir: options.evalDir});
        const bars = loadBars({manifestPath: config.data.manifest, from: window.from_ms, to: window.to_ms});
        const points = equityPoints({ledger, bars, spec: resolveSpec(config), window,
            dayOffsetMs: dayOffsetMs(config)});
        const judged = RB.judgedReturns(points, bars.length ? bars.open[0] : null);
        const series = RB.judgedDailyDoc(committed.manifest.run_id, replayed.manifest.ledger_sha256,
            judged.returns).points;
        const result = {fills: repro.compareRows(fills, committed.fills),
            series: repro.compareRows(series, committed.judged.points)};
        const ledgerSha256 = {thisRun: replayed.manifest.ledger_sha256, committed: committed.manifest.ledger_sha256,
            equal: replayed.manifest.ledger_sha256 === committed.manifest.ledger_sha256};
        const dataNote = (label, now, then) => `${label} sha256 ${now === then ? 'equals' : 'DIFFERS from'} the ` +
            `committed run's (this data ${now}, committed ${then})`;
        const lines = [repro.describe('fills', result.fills), repro.describe('hedged-day series', result.series),
            `ledger sha256 ${ledgerSha256.thisRun} ${ledgerSha256.equal ? 'equals' : 'differs from'} the committed ` +
                `${ledgerSha256.committed} (reported, not required)`,
            dataNote('1-minute data manifest', sha256File(config.data.manifest),
                committed.manifest.data.manifest_sha256),
            dataNote('funding file', sha256File(config.fundingHistory), committed.manifest.data.funding.sha256),
            `bars replayed ${replayed.manifest.summary.bars_replayed}, fills ${replayed.manifest.summary.fills}`];
        return Object.assign({ok: result.fills.equal && result.series.equal, lines, ledgerSha256,
            actual: {fills, series}}, result);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
}

module.exports = {reproduce, findCommittedRun, CONFIG_FILE, RUNS_DIR};
