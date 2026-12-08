/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Walk-forward testing (docs/backtest-walkforward.md): choose parameters on a training window, apply them
 * unchanged to the next unseen test window, roll forward, and judge only the stitched test windows.
 *
 * This module is the method: fold arithmetic, selection from training results, stitching and the report. It does not
 * run the engine. A caller passes `runWindow`, a function that runs one backtest window and returns its trade log;
 * scripts/backtest/walkforward.js passes the real one (the run command, so every window is a trial in the ledger).
 * Backtest only: nothing here places an order or talks to an exchange.
 *
 * Everything here is deterministic: no wall clock, no randomness. The same config and the same window results give
 * identical output.
 */
'use strict';

const crypto = require('crypto');

const {assertRangeAllowed, loadConfig: loadHoldoutConfig, HoldoutError} = require('./holdout');
const {computeMetrics} = require('./metrics');
const {CSV_COLUMNS} = require('./tradelog');
const {csvCell} = require('./csvcell');
const HistoricalDataConnector = require('./historicalconnector');
const {FUTURES_BOUNDARY_MS} = require('./futuresguard');
const {measure: measureProfit, resolveConfig: resolveProfitConfig} = require('./score');

/** The most candidates one walk-forward may try. A config may lower it, never raise it. */
const MAX_CANDIDATES = 32;
const MAX_MONTHS = 240;
const MODES = ['anchored', 'rolling'];
// The selection rules: the mean R of the training trades, or the profit score (docs/eval-profit.md): the lower bound
// of the weekly block bootstrap of that mean
const SELECTIONS = ['profit_score', 'expectancy_r'];
/** Test windows with fewer trades than this are called thin in the report (a reporting threshold, not a rule). */
const THIN_TEST_TRADES = 10;
// Keys of the run config that the walk-forward sets itself, so neither `base` nor a candidate may carry them
const WINDOW_KEYS = ['from', 'to', 'family', 'purpose'];
// Classify every run-config key here, in one of the two lists below; a test fails until a key that the run command
// accepts (RUN_CONFIG_KEYS in scripts/backtest/run.js) is in one of them (the tests 'every accepted run config key is
// classified' and 'every classified key is accepted by the run command'). The rule: a key that changes the market, the
// data, the costs, the funding, the account, the sizing or the strategy hypothesis is FIXED, with its reason (it is
// set in `base` and shared by every candidate). Only a zones rule, filter, entry or exit parameter is TUNABLE. Then
// update the list in docs/backtest-walkforward.md ("Candidate keys") and the allow and refuse tables in the tests.
const TUNABLE_KEYS = Object.freeze([
    'contextRules', 'zoneDetection', 'freshnessRules', 'scoringRules', 'scoreMode', 'exitRules', 'exitPlan',
    'trailMode', 'entryMode', 'stopBufferTicks', 'stopBufferAtr', 'timeStopBars', 'partialTarget',
    'slowTrendGate', 'zoneTradeMode', 'fundingFilter', 'minRiskCostMultiple', 'metaLabel', 'timeframes',
    'otaLimitMinScore', 'otaConfirmMinScore', 'otaTimeMaxBars', 'otaProfitFullR', 'otaProfitPartR',
    'otaStackGapFraction',
]);
const FIXED_KEYS = Object.freeze({
    ...Object.fromEntries(WINDOW_KEYS.map(key => [key, 'the walk-forward sets it per window'])),
    data: 'base sets the market data',
    datedFutures: 'base sets the dated-futures contracts the market data comes from',
    cmeFutures: 'base sets the CME dataset, the root and the fee per contract',
    instrument: 'base sets the market instrument',
    instrumentSpec: 'base sets the market instrument spec',
    venue: 'base sets the market venue',
    broker: 'base sets execution costs',
    fundingHistory: 'base sets the funding series',
    startingEquityBTC: 'base sets starting account equity',
    startingEquity: 'base sets starting account equity',
    marketSetup: 'base sets the market setup',
    sizingMode: 'sizing changes account risk and fee drag in R',
    riskSizing: 'V09 sizing changes account risk and fee drag in R',
    strategy: 'all candidates must test the same hypothesis with the same strategy',
    tsmom: 'benchmark parameters include account risk settings (maxLeverage and targetVol)',
    carry: 'base fixes the carry benchmark parameters',
});
// The `ota` score mode's parameters (scripts/backtest/run.js OPTIONAL_OTA_KEYS): each needs `scoreMode: 'ota'`
const OTA_KEYS = ['otaLimitMinScore', 'otaConfirmMinScore', 'otaTimeMaxBars', 'otaProfitFullR', 'otaProfitPartR',
    'otaStackGapFraction'];
const KNOWN_KEYS = ['family', 'purpose', 'base', 'from', 'to', 'mode', 'trainMonths', 'testMonths', 'candidates',
    'grid', 'maxCandidates', 'selection', 'minTrainTrades', 'minTrainExpectancyR'];

class WalkForwardError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'WalkForwardError';
        this.code = code;
    }
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const iso = (ms) => new Date(ms).toISOString();
/** sha256 of the normalised config's JSON text: the id of what was run. */
const configHash = (config) => sha256(JSON.stringify(config));
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** JSON text with object keys sorted, so two spellings of one parameter set compare equal. */
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (isPlainObject(value)) {
        return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function intInRange(value, label, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new WalkForwardError(`Config ${label} must be a whole number from ${min} to ${max}`, 'BAD_CONFIG');
    }
    return value;
}

// ------------------------------------------------------------------ candidates

function checkCandidateKeys(keys, number) {
    for (const key of keys) {
        if (TUNABLE_KEYS.includes(key)) continue;
        let reason;
        if (Object.prototype.hasOwnProperty.call(FIXED_KEYS, key)) {
            reason = `fixed because ${FIXED_KEYS[key]}; set it in base`;
        } else if (require('../../scripts/backtest/run').RUN_CONFIG_KEYS.includes(key)) {
            // Required here, not at the top: the run command is a script, and only a refusal needs its key list
            reason = 'a run-config key that nobody has classified: add it to TUNABLE_KEYS or FIXED_KEYS in ' +
                'src/backtest/walkforward.js';
        } else {
            reason = 'not a run-config key (check the spelling)';
        }
        throw new WalkForwardError(`Candidate ${number} may not set ${key}: ${reason}`, 'BAD_CONFIG');
    }
}

/**
 * The candidate parameter sets: an explicit list, or the cartesian product of a grid (keys sorted, values in the
 * order written), so the order is the same however the JSON was spelled.
 * @returns {Array<{id: string, overrides: Object}>}
 */
function expandCandidates(raw, cap) {
    if ((raw.candidates === undefined) === (raw.grid === undefined)) {
        throw new WalkForwardError('Config needs exactly one of candidates (a list) or grid (a product)',
            'BAD_CONFIG');
    }
    let sets;
    if (raw.candidates !== undefined) {
        if (!Array.isArray(raw.candidates)) {
            throw new WalkForwardError('Config candidates must be a list', 'BAD_CONFIG');
        }
        sets = raw.candidates;
    } else {
        if (!isPlainObject(raw.grid) || Object.keys(raw.grid).length === 0) {
            throw new WalkForwardError('Config grid must be an object with at least one key', 'BAD_CONFIG');
        }
        const keys = Object.keys(raw.grid).sort();
        // Every grid key would appear in the first candidate and every candidate after it.
        checkCandidateKeys(keys, 1);
        let size = 1;
        for (const key of keys) {
            if (!Array.isArray(raw.grid[key]) || raw.grid[key].length === 0) {
                throw new WalkForwardError(`Config grid.${key} must be a non-empty list of values`, 'BAD_CONFIG');
            }
            size *= raw.grid[key].length;
            if (size > cap) break;                 // refuse below, without building a huge product
        }
        if (size > cap) throw tooMany(`the grid has more than ${cap}`, cap);
        sets = keys.reduce((acc, key) => acc.flatMap(set => raw.grid[key].map(v => Object.assign({}, set, {[key]: v}))),
            [{}]);
    }
    if (sets.length === 0) throw new WalkForwardError('Config candidates must not be empty', 'BAD_CONFIG');
    if (sets.length > cap) throw tooMany(`${sets.length} candidates were given`, cap);
    const seen = new Set();
    return sets.map((overrides, i) => {
        if (!isPlainObject(overrides)) throw new WalkForwardError(`Candidate ${i + 1} must be an object`, 'BAD_CONFIG');
        if (raw.grid === undefined) checkCandidateKeys(Object.keys(overrides), i + 1);
        const text = canonical(overrides);
        if (seen.has(text)) throw new WalkForwardError(`Candidate ${i + 1} repeats an earlier candidate`, 'BAD_CONFIG');
        seen.add(text);
        return {id: `c${String(i + 1).padStart(2, '0')}`, overrides: JSON.parse(JSON.stringify(overrides))};
    });
}

/**
 * Refuse, when the config loads, a candidate whose `ota*` key would sit on a base that is not `scoreMode: 'ota'`
 * (issue #458): otherwise the run command refuses it only when the window runs.
 */
function checkOtaKeys(base, candidates) {
    for (const c of candidates) {
        const merged = Object.assign({}, base, c.overrides);
        const key = OTA_KEYS.find(k => merged[k] !== undefined);
        if (key !== undefined && merged.scoreMode !== 'ota') {
            throw new WalkForwardError(`Candidate ${c.id} sets ${key}, which needs scoreMode 'ota'; its scoreMode is ` +
                `${merged.scoreMode === undefined ? 'the default (threshold)' : JSON.stringify(merged.scoreMode)}`,
            'BAD_CONFIG');
        }
    }
}

function tooMany(what, cap) {
    return new WalkForwardError(`Too many candidates: ${what}, and the limit is ${cap}. Every candidate is run on ` +
        `every training window and is a trial in the ledger; a larger search needs a smaller grid.`,
        'TOO_MANY_CANDIDATES');
}

// ------------------------------------------------------------------ config

/**
 * Validate a walk-forward config and fill in defaults. Refuses a research end inside the holdout (through the
 * holdout guard, with purpose research), whatever else the config says.
 * @param {Object} raw
 * @param {Object} [options]
 * @param {string} [options.evalDir]  Where the holdout guard and the research end read the holdout config
 * @returns {Object} the normalised config that the run records and hashes (plain JSON)
 */
function normaliseConfig(raw, options = {}) {
    if (!isPlainObject(raw)) throw new WalkForwardError('Config must be a JSON object', 'BAD_CONFIG');
    for (const key of Object.keys(raw)) {
        if (!KNOWN_KEYS.includes(key)) throw new WalkForwardError(`Unknown config key ${key}`, 'BAD_CONFIG');
    }
    if (typeof raw.family !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw.family)) {
        throw new WalkForwardError('Config family is required: lower case letters, digits, ".", "_" and "-", at ' +
            'most 64 characters (docs/eval-trials.md)', 'BAD_CONFIG');
    }
    const purpose = raw.purpose === undefined ? '' : raw.purpose;
    if (typeof purpose !== 'string' || purpose.length > 200) {
        throw new WalkForwardError('Config purpose must be text of at most 200 characters', 'BAD_CONFIG');
    }
    const futures = isPlainObject(raw.base) && raw.base.cmeFutures !== undefined;
    if (!isPlainObject(raw.base) || (!futures && (!isPlainObject(raw.base.data) ||
        typeof raw.base.data.manifest !== 'string'))) {
        throw new WalkForwardError('Config base must be a run config with data.manifest or cmeFutures ' +
            '(docs/backtest.md, docs/futures-run.md)', 'BAD_CONFIG');
    }
    for (const key of WINDOW_KEYS) {
        if (raw.base[key] !== undefined) {
            throw new WalkForwardError(`Config base may not set ${key}: the walk-forward sets it per window`,
                'BAD_CONFIG');
        }
    }
    // A futures base trades on venue cme, whose folds start at 00:00 UTC on the first of a month (futures-run.md)
    const venueName = futures ? 'cme' : (raw.base.venue || 'deribit');
    const venue = HistoricalDataConnector.VENUES[venueName];
    if (!venue) throw new WalkForwardError(`Unknown venue ${venueName}`, 'BAD_CONFIG');

    const match = typeof raw.from === 'string' && /^(\d{4})-(\d{2})-01$/.exec(raw.from);
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) {
        throw new WalkForwardError('Config from must be the first day of a month (YYYY-MM-01): the folds are ' +
            'built from calendar-month edges', 'BAD_CONFIG');
    }
    const offsetMinutes = (venue.barOffsetsMinutes && venue.barOffsetsMinutes[1440]) || 0;
    const mode = raw.mode === undefined ? 'anchored' : raw.mode;
    if (!MODES.includes(mode)) {
        throw new WalkForwardError(`Config mode must be one of ${MODES.join(', ')}`, 'BAD_CONFIG');
    }
    const trainMonths = intInRange(raw.trainMonths === undefined ? 12 : raw.trainMonths, 'trainMonths', 1, MAX_MONTHS);
    const testMonths = intInRange(raw.testMonths === undefined ? 3 : raw.testMonths, 'testMonths', 1, MAX_MONTHS);
    const selection = raw.selection === undefined ? 'profit_score' : raw.selection;
    if (!SELECTIONS.includes(selection)) {
        throw new WalkForwardError(`Config selection must be one of ${SELECTIONS.join(', ')}`, 'BAD_CONFIG');
    }
    const minTrainTrades = intInRange(raw.minTrainTrades === undefined ? 30 : raw.minTrainTrades, 'minTrainTrades',
        1, 1e6);
    const minExp = raw.minTrainExpectancyR === undefined ? 0 : raw.minTrainExpectancyR;
    if (typeof minExp !== 'number' || !Number.isFinite(minExp)) {
        throw new WalkForwardError('Config minTrainExpectancyR must be a number', 'BAD_CONFIG');
    }
    const maxCandidates = raw.maxCandidates === undefined ? MAX_CANDIDATES :
        intInRange(raw.maxCandidates, 'maxCandidates', 1, MAX_CANDIDATES);

    const holdout = loadHoldoutConfig(options.evalDir);
    const fromMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, 1) + offsetMinutes * 60000;
    let toMs = holdout.holdoutStartMs;
    if (raw.to !== undefined) {
        if (typeof raw.to !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.to) || !Number.isFinite(Date.parse(raw.to))) {
            throw new WalkForwardError('Config to must be a UTC date (YYYY-MM-DD)', 'BAD_CONFIG');
        }
        toMs = Date.parse(raw.to);
    }
    // The guard decides, with purpose research: a research end inside the holdout throws HoldoutError. There is no
    // clamping here and no retry with a shorter range.
    if (fromMs < toMs) assertRangeAllowed({from: fromMs, to: toMs}, {evalDir: options.evalDir});
    if (!(fromMs < toMs)) throw new WalkForwardError('Config from must be before to', 'BAD_CONFIG');
    if (futures && toMs > FUTURES_BOUNDARY_MS) {
        throw new WalkForwardError('Config to is after 2025-12-01, the futures holdout: a futures walk-forward ' +
            'reads the research window only (docs/futures-run.md)', 'BAD_CONFIG');
    }

    const candidates = expandCandidates(raw, maxCandidates);
    checkOtaKeys(raw.base, candidates);
    const config = {
        family: raw.family, purpose: purpose, base: JSON.parse(JSON.stringify(raw.base)),
        from: iso(fromMs), to: iso(toMs), mode: mode, trainMonths: trainMonths, testMonths: testMonths,
        edge_offset_minutes: offsetMinutes, candidates: candidates, maxCandidates: maxCandidates,
        selection: selection, minTrainTrades: minTrainTrades, minTrainExpectancyR: minExp,
    };
    if (buildFolds(config).length === 0) {
        throw new WalkForwardError(`No fold fits: the research period ${config.from} to ${config.to} is shorter ` +
            `than trainMonths + testMonths (${trainMonths} + ${testMonths} months)`, 'NO_FOLDS');
    }
    return config;
}

// ------------------------------------------------------------------ folds

const monthIndex = (ms) => new Date(ms).getUTCFullYear() * 12 + new Date(ms).getUTCMonth();

/**
 * The folds of a normalised config. Edges are the first of a month at the venue's daily-bar boundary (08:00 UTC on
 * Deribit), so a daily bar is never cut between training and testing. The step is the test length. The last fold's
 * test window ends at or before the research end, which is never later than the holdout start.
 * A pure function: it reads no data and runs nothing.
 * @returns {Array<{fold: number, train_from: string, train_to: string, test_from: string, test_to: string,
 *   train_from_ms: number, train_to_ms: number, test_from_ms: number, test_to_ms: number}>}
 */
function buildFolds(config) {
    const offsetMs = (config.edge_offset_minutes || 0) * 60000;
    const edge = (index) => Date.UTC(Math.floor(index / 12), index % 12, 1) + offsetMs;
    const firstIndex = monthIndex(Date.parse(config.from) - offsetMs);
    const endMs = Date.parse(config.to);
    const folds = [];
    for (let k = 0; ; k++) {
        const testFromIndex = firstIndex + config.trainMonths + k * config.testMonths;
        const testToIndex = testFromIndex + config.testMonths;
        if (!(edge(testToIndex) <= endMs)) break;           // also stops on NaN, which would never break
        const trainFromIndex = config.mode === 'rolling' ? testFromIndex - config.trainMonths : firstIndex;
        const f = {fold: k + 1, train_from_ms: edge(trainFromIndex), train_to_ms: edge(testFromIndex),
            test_from_ms: edge(testFromIndex), test_to_ms: edge(testToIndex)};
        f.train_from = iso(f.train_from_ms);
        f.train_to = iso(f.train_to_ms);
        f.test_from = iso(f.test_from_ms);
        f.test_to = iso(f.test_to_ms);
        folds.push(f);
    }
    return folds;
}

/**
 * How many folds buildFolds(config) returns, computed without building them (O(1)), so a caller can refuse a config
 * with an unreasonable span before the fold list exists. The k-th fold fits when its test end edge is at or before the
 * research end, and edges rise with the month index, so the count is a floor division of whole months.
 */
function foldCount(config) {
    const offsetMs = (config.edge_offset_minutes || 0) * 60000;
    const firstIndex = monthIndex(Date.parse(config.from) - offsetMs);
    const lastIndex = monthIndex(Date.parse(config.to) - offsetMs);
    // Fail closed: a date or offset outside the Date range gives NaN, which must read as "too many", never as 0.
    if (!Number.isFinite(firstIndex) || !Number.isFinite(lastIndex)) return Infinity;
    return Math.max(0, Math.floor((lastIndex - firstIndex - config.trainMonths) / config.testMonths));
}

/** The fold table as text: one row per fold, dates only, so it can be read before anything is run. */
function formatFoldTable(config, folds) {
    const day = (s) => s.slice(0, 10);
    const two = (n) => String(n).padStart(2, '0');
    const clock = `${two(Math.floor(config.edge_offset_minutes / 60))}:${two(config.edge_offset_minutes % 60)}`;
    const lines = [
        `Walk-forward folds (${config.mode}, train ${config.trainMonths} months, test ${config.testMonths} months, ` +
        `research end ${day(config.to)}, edges at ${clock} UTC)`,
        'fold  train from   train to     test from    test to      train days  test days',
    ];
    for (const f of folds) {
        const days = (a, b) => String(Math.round((b - a) / 86400000));
        lines.push([String(f.fold).padEnd(4), day(f.train_from).padEnd(11), day(f.train_to).padEnd(11),
            day(f.test_from).padEnd(12), day(f.test_to).padEnd(12), days(f.train_from_ms, f.train_to_ms).padEnd(11),
            days(f.test_from_ms, f.test_to_ms)].join('  '));
    }
    lines.push(`${folds.length} folds x ${config.candidates.length} candidates: up to ` +
        `${folds.length * config.candidates.length} training runs and ${folds.length} test runs`);
    return lines.join('\n');
}

// ------------------------------------------------------------------ selection

const usable = (t) => Number.isFinite(t.r_multiple) && Number.isFinite(t.exit_ms);

/**
 * The selection figures of a trade log: how many trades have an R and an exit time, their mean R, and `score`, the
 * number a candidate is ranked on. For `expectancy_r` the score is the mean R. For `profit_score` it is the profit
 * score's own figure (`measure` in src/backtest/score.js, default thresholds): the lower bound of the weekly block
 * bootstrap of the mean R, never above the mean, and null when the trades fall in fewer than two weekly blocks. The
 * profit score's floors need baselines and a doubled-cost run per candidate and are not applied here: the trade floor
 * below stands in for them. This is the one function to replace to change the rule.
 */
function scoreTrades(trades, selection = 'expectancy_r') {
    const used = trades.filter(usable);
    const n = used.length;
    const mean = n ? used.reduce((a, t) => a + t.r_multiple, 0) / n : null;
    if (selection === 'profit_score') {
        const m = measureProfit(used, resolveProfitConfig());
        return {n_trades: n, mean_r: mean, score: m.score};
    }
    return {n_trades: n, mean_r: mean, score: mean};
}

/**
 * Pick one candidate from TRAINING results only. A candidate is selectable when its training window has at least
 * `minTrainTrades` trades and a selection score above `minTrainExpectancyR` (a score that is not defined fails). The
 * best score wins; a tie goes to the candidate with more training trades, then to the earlier one in the config. No
 * selectable candidate gives null.
 * @param {Array<{candidate_id: string, n_trades: number, score: (number|null)}>} scored in config order
 * @returns {{selected: (string|null), selectable: Object}} `selectable` maps each id to null or the reason it failed
 */
function selectCandidate(scored, floors) {
    const failed = {};
    let best = null;
    for (const s of scored) {
        if (!(s.n_trades >= floors.minTrainTrades)) {
            failed[s.candidate_id] = `${s.n_trades} training trades, below the floor of ${floors.minTrainTrades}`;
        } else if (!(s.score > floors.minTrainExpectancyR)) {
            failed[s.candidate_id] = s.score === null || s.score === undefined ?
                'training score not defined (fewer than 2 weekly blocks of trades)' :
                `training score ${s.score} R, not above ${floors.minTrainExpectancyR} R`;
        } else {
            failed[s.candidate_id] = null;
            const better = best === null || s.score > best.score ||
                (s.score === best.score && s.n_trades > best.n_trades);
            if (better) best = s;
        }
    }
    return {selected: best ? best.candidate_id : null, selectable: failed};
}

// ------------------------------------------------------------------ the run

const pad2 = (n) => String(n).padStart(2, '0');

/** The ledger purpose for one window: it carries the counts the later statistics need (docs/eval-trials.md). */
function windowPurpose(config, configHash, id, nFolds, fold, role, candidateId) {
    return `walk-forward ${id} config ${configHash.slice(0, 12)}: ${nFolds} folds x ` +
        `${config.candidates.length} candidates; fold ${fold}/${nFolds} ${role}, candidate ${candidateId}` +
        (config.purpose ? `; ${config.purpose}` : '');
}

function checkWindowTrades(result, window, label) {
    if (!result || !Array.isArray(result.trades)) {
        throw new WalkForwardError(`${label}: the window runner returned no trade list`, 'BAD_RESULT');
    }
    for (const t of result.trades) {
        const late = Number.isFinite(t.exit_ms) && t.exit_ms > window.to_ms;
        if (!(t.entry_ms >= window.from_ms) || !(t.entry_ms < window.to_ms) || late) {
            throw new WalkForwardError(`${label}: trade ${t.trade_id} lies outside its window ` +
                `${iso(window.from_ms)} to ${iso(window.to_ms)}`, 'OUTSIDE_WINDOW');
        }
    }
}

/**
 * Run the walk-forward. For each fold: every candidate on the training window, one selection from those results,
 * then the selected candidate unchanged on the test window. A fold with nothing selectable is flat: no test run, and
 * its test window adds no trades.
 * @param {Object} config  from normaliseConfig
 * @param {Object} options
 * @param {function(Object): Promise<Object>} options.runWindow  ({role, fold, candidate, from, to, from_ms, to_ms,
 *   purpose, run_id}) => {trades, unfilled, run_id, trial_id, funding_modelled}; trades as buildTradeLog makes them
 * @param {string} [options.id]  The walk-forward id, written into the ledger purposes
 * @param {function(string)} [options.log]
 * @returns {Promise<Object>} {id, config_sha256, folds, trades, equity, metrics, counts, warnings}
 */
async function runWalkForward(config, {runWindow, id, log = () => {}} = {}) {
    if (typeof runWindow !== 'function') throw new WalkForwardError('runWindow is required', 'BAD_CONFIG');
    const hash = configHash(config);
    const wfId = id || `wf-${hash.slice(0, 12)}`;
    const folds = buildFolds(config);
    const results = [];
    const oos = [];
    const counts = {folds: folds.length, candidates: config.candidates.length, train_runs: 0, test_runs: 0};
    const fundingFlags = new Set();
    // A futures walk-forward (futures-run.md) records the instrument and the dataset manifest sha256 of its runs
    const datasets = new Set();
    let unfilled = 0;

    for (const f of folds) {
        const train = [];
        for (const candidate of config.candidates) {
            const window = {from_ms: f.train_from_ms, to_ms: f.train_to_ms};
            log(`fold ${f.fold}/${folds.length} train ${candidate.id}`);
            const res = await runWindow({role: 'train', fold: f.fold, candidate: candidate, from: f.train_from,
                to: f.train_to, from_ms: window.from_ms, to_ms: window.to_ms,
                purpose: windowPurpose(config, hash, wfId, folds.length, f.fold, 'train', candidate.id),
                run_id: `f${pad2(f.fold)}-train-${candidate.id}`});
            checkWindowTrades(res, window, `fold ${f.fold} train ${candidate.id}`);
            addDataset(datasets, res, `fold ${f.fold} train ${candidate.id}`);
            counts.train_runs++;
            train.push(Object.assign({candidate_id: candidate.id}, scoreTrades(res.trades, config.selection),
                {run_id: res.run_id || null, trial_id: res.trial_id || null}));
        }
        const {selected, selectable} = selectCandidate(train, config);
        for (const row of train) row.not_selectable = selectable[row.candidate_id];
        const entry = {fold: f.fold, train_from: f.train_from, train_to: f.train_to, test_from: f.test_from,
            test_to: f.test_to, candidates: train, selected: selected, selected_overrides: null,
            train: null, test: {n_trades: 0, mean_r: null, run_id: null, trial_id: null, open_at_end: 0}, flat: true};
        if (selected !== null) {
            const candidate = config.candidates.find(c => c.id === selected);
            entry.selected_overrides = candidate.overrides;
            const chosen = train.find(r => r.candidate_id === selected);
            entry.train = {n_trades: chosen.n_trades, mean_r: chosen.mean_r, score: chosen.score};
            const window = {from_ms: f.test_from_ms, to_ms: f.test_to_ms};
            log(`fold ${f.fold}/${folds.length} test with ${selected}`);
            const res = await runWindow({role: 'test', fold: f.fold, candidate: candidate, from: f.test_from,
                to: f.test_to, from_ms: window.from_ms, to_ms: window.to_ms,
                purpose: windowPurpose(config, hash, wfId, folds.length, f.fold, 'test', selected),
                run_id: `f${pad2(f.fold)}-test-${selected}`});
            checkWindowTrades(res, window, `fold ${f.fold} test ${selected}`);
            addDataset(datasets, res, `fold ${f.fold} test ${selected}`);
            counts.test_runs++;
            const score = scoreTrades(res.trades);
            entry.flat = false;
            entry.test = Object.assign({}, score, {run_id: res.run_id || null, trial_id: res.trial_id || null,
                open_at_end: res.trades.filter(t => t.open_at_end).length});
            unfilled += Number.isFinite(res.unfilled) ? res.unfilled : 0;
            if (typeof res.funding_modelled === 'boolean') fundingFlags.add(res.funding_modelled);
            for (const t of res.trades) {
                oos.push(Object.assign({}, t, {fold: f.fold, candidate_id: selected, run_trade_id: t.trade_id}));
            }
        } else {
            log(`fold ${f.fold}/${folds.length} no selectable candidate: flat`);
        }
        results.push(entry);
    }
    counts.runs = counts.train_runs + counts.test_runs;
    oos.forEach((t, i) => { t.trade_id = i + 1; });

    const window = {from_ms: folds[0].test_from_ms, to_ms: folds[folds.length - 1].test_to_ms};
    const metrics = computeMetrics(oos, {window: window, unfilledBrackets: unfilled,
        fundingModelled: fundingFlags.size === 1 ? [...fundingFlags][0] : undefined});
    return {id: wfId, config_sha256: hash, folds: results, trades: oos, equity: equityCurve(oos),
        metrics: metrics, counts: counts, warnings: warnings(config, results, metrics, fundingFlags), window: window,
        datasets: [...datasets].sort()};
}

/** Note a window's futures dataset; a second, different one stops the walk-forward at that window. */
function addDataset(datasets, res, label) {
    if (!res.dataset_sha256) return;
    datasets.add(res.dataset_sha256);
    datasetSha([...datasets].sort(), label);
}

/** Cumulative R of the stitched trades by exit time. Trades with no R or no exit time are not on the curve. */
function equityCurve(trades) {
    const rows = trades.filter(usable).sort((a, b) => a.exit_ms - b.exit_ms || a.entry_ms - b.entry_ms ||
        a.trade_id - b.trade_id);
    let total = 0;
    return rows.map(t => {
        total += t.r_multiple;
        return {trade_id: t.trade_id, fold: t.fold, exit_time: iso(t.exit_ms), r_multiple: t.r_multiple,
            cumulative_r: Math.round(total * 1e9) / 1e9};
    });
}

function warnings(config, folds, metrics, fundingFlags) {
    const out = [];
    const flat = folds.filter(f => f.flat).length;
    if (flat > 0) {
        out.push(`${flat} of ${folds.length} folds had no selectable candidate and are scored flat (no trades, no ` +
            `test run).`);
    }
    const thin = folds.filter(f => !f.flat && f.test.n_trades < THIN_TEST_TRADES).length;
    if (thin > 0) {
        out.push(`${thin} of ${folds.length} folds had fewer than ${THIN_TEST_TRADES} test trades: a per-fold ` +
            `figure from so few trades says little.`);
    }
    const open = folds.reduce((a, f) => a + f.test.open_at_end, 0);
    if (open > 0) {
        out.push(`${open} test trade(s) were still open at the end of their window and are marked to market there ` +
            `(open_at_end); a real forward test would have let them run.`);
    }
    if (fundingFlags.has(false)) {
        out.push('Funding was not modelled in at least one window, which flatters long positions.');
    }
    if (fundingFlags.size > 1) out.push('Windows disagree on whether funding was modelled.');
    if (metrics.sample.trades < 100) {
        out.push(`The stitched out-of-sample log has ${metrics.sample.trades} trades with an R multiple, below the ` +
            `go/no-go floor of 100 (docs/plans/strategy-alignment-plan.md, section 6).`);
    }
    return out;
}

// ------------------------------------------------------------------ writing

/**
 * The stitched trade log as CSV: the trade log's columns, then fold and candidate, then the trade's id in its run.
 * @param {Array<Object>} trades
 * @param {{firstHour?: boolean}} [options]  `firstHour`: the walk-forward is over a CME futures config, so the column
 *        `first_hour` (T28a rule 5.7) is written even when no trade carries it, and the six cells' files share one
 *        schema (issue #482)
 */
function tradesToCsv(trades, options = {}) {
    // A CME futures walk-forward's trades carry `first_hour` (T28a rule 5.7); no other run's do
    const extra = options.firstHour || trades.some(t => t.first_hour !== undefined) ? ['first_hour'] : [];
    const columns = CSV_COLUMNS.concat(extra, ['fold', 'candidate_id', 'run_trade_id']);
    const lines = [columns.join(',')];
    for (const t of trades) lines.push(columns.map(c => csvCell(t[c])).join(','));
    return lines.join('\n') + '\n';
}

function equityToCsv(rows) {
    const columns = ['trade_id', 'fold', 'exit_time', 'r_multiple', 'cumulative_r'];
    return [columns.join(',')].concat(rows.map(r => columns.map(c => csvCell(r[c])).join(','))).join('\n') + '\n';
}

const fmt = (x, d = 3) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));

/** Training-versus-test decay over the folds that traded, from the per-fold figures. */
function decay(folds) {
    const traded = folds.filter(f => !f.flat && f.train && f.train.n_trades > 0);
    const wmean = (rows, pick) => {
        const n = rows.reduce((a, f) => a + pick(f).n_trades, 0);
        return n === 0 ? null : rows.reduce((a, f) => a + pick(f).n_trades * pick(f).mean_r, 0) / n;
    };
    const tested = traded.filter(f => f.test.n_trades > 0);
    const train = wmean(tested, f => f.train);
    const test = wmean(tested, f => f.test);
    return {folds_traded: traded.length, folds_with_test_trades: tested.length, train_mean_r: train,
        test_mean_r: test, decay_r: train !== null && test !== null ? train - test : null};
}

/**
 * The machine-readable result: everything the report shows, plus the stitched metrics. A futures walk-forward adds
 * `futures`: the root, the instrument and the dataset manifest sha256 its windows read (one, or the run is refused).
 */
function resultJson(config, result) {
    const f = config.base.cmeFutures;
    const futures = f ? {futures: {root: f.root, instrument: require('./futuresrun').instrumentOf(f.root),
        dataset_manifest_sha256: datasetSha(result.datasets)}} : {};
    return {id: result.id, config_sha256: result.config_sha256, counts: result.counts,
        window: {from: iso(result.window.from_ms), to: iso(result.window.to_ms)},
        decay: decay(result.folds), warnings: result.warnings,
        trial_count_note: `${result.counts.runs} trials in the ledger for this walk-forward: ` +
            `${result.counts.train_runs} training and ${result.counts.test_runs} test runs, from ` +
            `${result.counts.folds} folds x ${result.counts.candidates} candidates`,
        out_of_sample: result.metrics, ...futures};
}

/** The one dataset manifest sha256 every window read; null when no window ran. */
function datasetSha(datasets = [], label = null) {
    if (datasets.length > 1) {
        throw new WalkForwardError(`The windows read ${datasets.length} different futures datasets ` +
            `(${datasets.join(', ')}): the data changed during the walk-forward` + (label ? ` (at ${label})` : ''),
        'DATA_CHANGED');
    }
    return datasets.length ? datasets[0] : null;
}

function renderReport(config, result) {
    const m = result.metrics;
    const d = decay(result.folds);
    const e = m.expectancy_r;
    const lines = [
        `# Walk-forward ${result.id}`, '',
        'Backtest only. The figures below are out-of-sample in the walk-forward sense: each test window was run with ' +
        'parameters chosen on earlier data only. They are not a forward test, and they say nothing about the future ' +
        'on their own (docs/backtest-walkforward.md, "What walk-forward does not protect against").', '',
        `- Config sha256: \`${result.config_sha256}\``,
        `- Family: \`${config.family}\``,
        `- Mode: ${config.mode}, ${config.trainMonths} months of training, ${config.testMonths} of testing`,
        `- Out-of-sample span: ${iso(result.window.from_ms)} to ${iso(result.window.to_ms)}`,
        `- Candidates: ${config.candidates.length}; folds: ${result.counts.folds}; runs (trials): ` +
        `${result.counts.runs} (${result.counts.train_runs} training, ${result.counts.test_runs} test)`,
        `- Selection: ${config.selection}, floor ${config.minTrainTrades} training trades and a score above ` +
        `${config.minTrainExpectancyR}`, ''];
    if (result.warnings.length > 0) {
        lines.push('## Read this first', '', ...result.warnings.map(w => `- ${w}`), '');
    }
    lines.push('## Stitched out-of-sample result', '',
        '| Figure | Value | n |', '|---|---|---|',
        `| Trades with an R multiple | ${m.sample.trades} | ${m.sample.trades} |`,
        `| Expectancy (R) | ${fmt(e.value)} | ${e.n} |`,
        `| 95% bootstrap interval of expectancy | ${e.bootstrap_ci95 ? `${fmt(e.bootstrap_ci95[0])} to ` +
            `${fmt(e.bootstrap_ci95[1])}` : 'n/a'} | ${e.n} |`,
        `| Win rate | ${fmt(m.win_rate.value)} | ${m.win_rate.n} |`,
        `| Max drawdown (R) | ${fmt(m.max_drawdown_r.value, 2)} | ${m.max_drawdown_r.n} |`, '',
        'The full metrics (by year, drawdown at fixed risk fractions, exclusions) are in `metrics.json`.', '',
        'The interval treats the stitched trades as one process. It does not account for the choice among ' +
        `${config.candidates.length} candidates in each of ${result.counts.folds} folds (${result.counts.runs} ` +
        'trials in the ledger): do not quote it as a plain confidence interval. The expectancy is per trade, and ' +
        'folds scored flat add no trades.', '',
        '## Folds', '',
        '| Fold | Train | Test | Selected | Train n | Train R | Test n | Test R |',
        '|---|---|---|---|---|---|---|---|');
    for (const f of result.folds) {
        lines.push(`| ${f.fold} | ${f.train_from.slice(0, 10)} to ${f.train_to.slice(0, 10)} | ` +
            `${f.test_from.slice(0, 10)} to ${f.test_to.slice(0, 10)} | ` +
            `${f.selected ? `${f.selected} ${JSON.stringify(f.selected_overrides)}` : 'none (flat)'} | ` +
            `${f.train ? f.train.n_trades : 'n/a'} | ${f.train ? fmt(f.train.mean_r) : 'n/a'} | ` +
            `${f.flat ? 'n/a' : f.test.n_trades} | ${f.flat ? 'n/a' : fmt(f.test.mean_r)} |`);
    }
    lines.push('', '## Training versus test', '',
        `Over the ${d.folds_with_test_trades} folds that traded in both windows, the trade-weighted mean R of the ` +
        `selected set was ${fmt(d.train_mean_r)} in training and ${fmt(d.test_mean_r)} in testing (a gap of ` +
        `${fmt(d.decay_r)} R). The training figure is the best of ${config.candidates.length} candidates, so it is ` +
        `optimistic by construction; a large gap means the selection mostly found noise. Per-candidate training ` +
        `figures are in \`folds.json\`.`, '');
    return lines.join('\n');
}

module.exports = {
    WalkForwardError, HoldoutError, MAX_CANDIDATES, THIN_TEST_TRADES, TUNABLE_KEYS, FIXED_KEYS,
    normaliseConfig, expandCandidates, buildFolds, foldCount, formatFoldTable, scoreTrades, selectCandidate,
    runWalkForward,
    equityCurve, tradesToCsv, equityToCsv, resultJson, renderReport, decay, canonical, configHash, windowPurpose,
};
