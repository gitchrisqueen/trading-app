/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * A small trial ledger for the leaderboard tests (issue #86), written through the ledger's own public functions in a
 * temporary folder, with synthetic trades whose R hash the ledger records exactly as a real run does. No run folder,
 * no market data.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const trials = require('../../src/backtest/trials');
const {seededRandom} = require('../../src/backtest/metrics');
const {windowPurpose} = require('../../src/backtest/walkforward');
const {costs2xPurpose, costs2xFamily} = require('../../src/backtest/costs2x');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const DAY = 24 * 3600 * 1000;

const BROKER = {makerFee: 0.0001, takerFee: 0.0003, slippageTicks: 1, fundingRate8h: 0.0001};
const DOUBLED = {makerFee: 0.0002, takerFee: 0.0006, slippageTicks: 2, fundingRate8h: 0.0002};
// A walk-forward's doubled-cost run doubles fees and slippage and leaves funding alone
const WF_DOUBLED = {makerFee: 0.0002, takerFee: 0.0006, slippageTicks: 2, fundingRate8h: 0.0001};

/** `n` trades spread evenly from `from` to `to`, each held two days, R drawn around `mean`. */
function makeTrades(n, from, to, mean, seed) {
    const r = seededRandom(seed);
    const fromMs = Date.parse(from);
    const step = (Date.parse(to) - fromMs - 3 * DAY) / n;
    const out = [];
    for (let i = 0; i < n; i++) {
        const entry = Math.round(fromMs + i * step);
        out.push({entry_ms: entry, exit_ms: entry + 2 * DAY, r_multiple: Math.round((mean + 2 * (r() - 0.5)) * 1e6) /
            1e6});
    }
    return out;
}

/** Write one trial. `trades` null writes a failed trial. Returns its ledger row facts. */
function writeTrial(dir, spec) {
    const config = Object.assign({instrument: 'BTC-PERPETUAL', venue: 'deribit', from: spec.from, to: spec.to,
        key: spec.key}, spec.broker ? {broker: spec.broker} : {});
    const params = {key: spec.key};
    const handle = trials.startTrial({
        family: spec.family, purpose: spec.purpose || 'leaderboard test', runId: spec.runId, config,
        configHash: sha256(JSON.stringify(config)), paramHash: sha256(JSON.stringify(params)), params,
        instrument: 'BTC-PERPETUAL', venue: 'deribit', from: spec.from, to: spec.to, timeframes: {HTF: '1D'},
        timeframePreset: 'daily', costs: {broker: config.broker || {}}, data: {manifest_sha256: spec.dataSha ||
            sha256('m'), files: {}},
    }, {trialsDir: dir, writer: spec.writer || 'w1', git: spec.git || CLEAN, time: new Date(T0 + spec.i * 60000)});
    if (spec.trades === null) {
        trials.failTrial(handle, {error: {name: 'Error', message: 'synthetic'}, barsReplayed: 0},
            {time: new Date(T0 + spec.i * 60000 + 1000)});
        return null;
    }
    const metrics = trials.summariseReturns(spec.trades, {from_ms: Date.parse(spec.from), to_ms: Date.parse(spec.to)});
    const ledgerSha = sha256(`ledger-${spec.runId}`);
    trials.finishTrial(handle, {ledgerSha256: ledgerSha, wallSeconds: 1, metrics},
        {time: new Date(T0 + spec.i * 60000 + 1000)});
    return {ledgerSha};
}

const FROM = '2020-01-06T00:00:00.000Z';
const TO = '2021-01-04T00:00:00.000Z';

/**
 * The fixture ledger:
 *  - family zone-test: run-a (scored run, 60 trades) and run-a2 (the same at doubled costs), run-c (no R trades),
 *    run-d (failed);
 *  - family wf-test: walk-forward wf1, 2 folds x 1 candidate, both folds traded. With `options.costs2x` its trials
 *    carry the base costs and the family wf-test-costs2x holds each fold's test run again at doubled fees and
 *    slippage (trades d1 and d2, drawn around a mean of 1.5 R). `options.costs2xBroker`, `costs2xGit` and
 *    `costs2xDataSha` change what the doubled trials record, for the tests that must refuse or flag them;
 *    `costs2xMean` is their mean R. `options.wfBroker` gives the walk-forward the base costs without the doubled
 *    family; `options.flatSecond` leaves fold 2 flat: no test trial, no doubled-cost trial.
 * Returns {trialsDir, trades: {a, a2, t1, t2, d1, d2}, ledger: {a, a2}}.
 */
function buildLedger(root, options = {}) {
    const dir = path.join(root, 'trials');
    fs.mkdirSync(dir, {recursive: true});
    const a = makeTrades(60, FROM, TO, 0.4, 1);
    const a2 = makeTrades(60, FROM, TO, 0.3, 2);
    const ledger = {};
    ledger.a = writeTrial(dir, {i: 1, family: 'zone-test', key: 'set1', runId: 'run-a', from: FROM, to: TO,
        broker: BROKER, trades: a, purpose: options.purpose});
    ledger.a2 = writeTrial(dir, {i: 2, family: 'zone-test', key: 'set1', runId: 'run-a2', from: FROM, to: TO,
        broker: DOUBLED, trades: a2});
    // Over a shorter window than run-a, so the family's sets are misaligned: the tests need no 12,870-combination PBO
    writeTrial(dir, {i: 3, family: 'zone-test', key: 'set3', runId: 'run-c', from: FROM, to: '2020-07-06T00:00:00.000Z',
        trades: []});
    writeTrial(dir, {i: 4, family: 'zone-test', key: 'set4', runId: 'run-d', from: FROM, to: TO, trades: null});

    const wfBroker = options.costs2x || options.wfBroker ? {broker: BROKER} : {};
    const wfConfig = {candidates: [{}]};
    const hash = 'abcdef012345'.padEnd(64, '0');
    const purpose = (fold, role) => windowPurpose(wfConfig, hash, 'wf1', 2, fold, role, 'c01');
    const f1 = {from: '2020-01-01T08:00:00.000Z', to: '2021-01-01T08:00:00.000Z'};
    const f2 = {from: '2020-01-01T08:00:00.000Z', to: '2021-04-01T08:00:00.000Z'};
    const t1w = {from: '2021-01-01T08:00:00.000Z', to: '2021-04-01T08:00:00.000Z'};
    const t2w = {from: '2021-04-01T08:00:00.000Z', to: '2021-07-01T08:00:00.000Z'};
    const t1 = makeTrades(30, t1w.from, t1w.to, 0.5, 3);
    const t2 = makeTrades(30, t2w.from, t2w.to, 0.5, 4);
    writeTrial(dir, Object.assign({i: 5, family: 'wf-test', key: 'c01', runId: 'f01-train-c01',
        trades: makeTrades(40, f1.from, f1.to, 0.2, 5), purpose: purpose(1, 'train')}, wfBroker, f1));
    writeTrial(dir, Object.assign({i: 6, family: 'wf-test', key: 'c01', runId: 'f01-test-c01', trades: t1,
        purpose: purpose(1, 'test')}, wfBroker, t1w));
    writeTrial(dir, Object.assign({i: 7, family: 'wf-test', key: 'c01', runId: 'f02-train-c01',
        trades: makeTrades(50, f2.from, f2.to, 0.2, 6), purpose: purpose(2, 'train')}, wfBroker, f2));
    if (!options.flatSecond) {
        writeTrial(dir, Object.assign({i: 8, family: 'wf-test', key: 'c01', runId: 'f02-test-c01', trades: t2,
            purpose: purpose(2, 'test')}, wfBroker, t2w));
    }
    const out = {trialsDir: dir, trades: {a, a2, t1, t2}, ledger};
    if (options.costs2x) {
        const mean2x = options.costs2xMean === undefined ? 1.5 : options.costs2xMean;
        const d1 = makeTrades(30, t1w.from, t1w.to, mean2x, 7);
        const d2 = makeTrades(30, t2w.from, t2w.to, mean2x, 8);
        const doubled = (i, fold, win, trades) => writeTrial(dir, Object.assign({i, family: costs2xFamily('wf-test'),
            key: 'c01', runId: `f0${fold}-test-c01-costs2x`, broker: options.costs2xBroker || WF_DOUBLED, trades,
            git: options.costs2xGit, dataSha: options.costs2xDataSha,
            purpose: costs2xPurpose({id: 'wf1', config12: 'abcdef012345', folds: 2, fold, candidate: 'c01'})}, win));
        doubled(9, 1, t1w, d1);
        if (!options.flatSecond) doubled(10, 2, t2w, d2);
        Object.assign(out.trades, {d1, d2});
    }
    return out;
}

/** The ledger rows of a folder, by run id. */
function rowsByRun(trialsDir) {
    const view = trials.loadLedgers(trialsDir);
    const rows = trials.summaryTable(trials.buildTrials(view));
    return new Map(rows.map(r => [r.run_id, r]));
}

/** A baselines.json for run-a that the score accepts (1,000 seeds, master seed 1, the run's own trades). */
function baselinesFor(row, trades, p95 = 0.05) {
    const withR = trades.filter(t => Number.isFinite(t.r_multiple));
    const mean = withR.reduce((s, t) => s + t.r_multiple, 0) / withR.length;
    return {run_id: row.run_id, config_sha256: row.config_hash, ledger_sha256: row.ledger_sha256,
        strategy: {trades: withR.length, expectancy_r: mean},
        random_entry_applies: true, random_entry_reason_code: null, random_entry_reason: null,
        random_entry: {seeds_count: 1000, master_seed: 1, expectancy_r: {distribution: {p95, p95_ci95: [0.04, 0.06]}},
            weekly_mean_r: {week_start: row.weekly_r.week_start, values: row.weekly_r.values.map(() => -0.01)}}};
}

/**
 * A baselines.json for a run with no R trades, in the form the baselines command writes since issue #146 (PR #175):
 * random_entry_applies false with the reason, random_entry null, no buy_and_hold.
 */
function noRBaselinesFor(row, trades) {
    return {run_id: row.run_id, config_sha256: row.config_hash, ledger_sha256: row.ledger_sha256,
        strategy: {trades: trades.length, trades_with_r: 0, open_at_end: 0, exposure: 1},
        random_entry_applies: false, random_entry_reason_code: trades.length ? 'no_r_trades' : 'no_trades',
        random_entry_reason: 'The run took no trade, so there is no trade count, stop distance or target to match.',
        random_entry: null, random_entry_entry_cost_bound: null};
}

/** A score.json for run-a, as npm run eval:score writes it (only the fields the card writer reads). */
function scoreDocFor(row, row2, baselinesSha, checks) {
    return {inputs: {trial_id: row.trial_id, run_id: row.run_id, costs2x_run_id: row2.run_id,
        baselines_sha256: baselinesSha},
    sample: {periods: [{from: FROM, to: TO}]},
    checks: checks || require('../../src/backtest/leaderboard').REQUIRED_WRITER_CHECKS.map(name => ({name,
        ok: true, detail: null}))};
}

module.exports = {buildLedger, rowsByRun, baselinesFor, noRBaselinesFor, scoreDocFor, makeTrades, writeTrial, sha256,
    FROM, TO, BROKER, DOUBLED, WF_DOUBLED};
