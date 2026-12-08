#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Run one backtest from a config file and write its outputs to runs/<run id>/. See docs/backtest.md.
 *
 *   npm run backtest -- --config path/to/config.json [--out runs] [--run-id name] [--quiet]
 *
 * Backtest only: the simulated broker places no real orders and nothing talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HistoricalDataConnector = require('../../src/backtest/historicalconnector');
const {runBacktest, resolveTimeframes, warmupStart, hashJson, refusalCounts, PRESETS} =
    require('../../src/backtest/runner');
const {CONTEXT_RULES, ZONE_DETECTIONS, FRESHNESS_RULES, SCORING_RULES, SCORE_MODES, createParams,
    DEFAULT_PARAMS, assertScoringRules} = require('../../src/engine/params');
const exits = require('../../src/engine/exits');
const {MARKET_SETUPS} = require('../../src/engine/market');
const {SIZING_MODES} = require('../../src/engine/sizing');
// V09 (issue #104): volatility target and capped fractional Kelly, written only when set (docs/sizing.md)
const {resolveRiskSizing} = require('../../src/engine/risksizing');
const tsmom = require('../../src/strategies/tsmom');
const fundingFilter = require('../../src/engine/fundingfilter');
const metaLabel = require('../../src/engine/metalabel');
const slowTrend = require('../../src/engine/slowtrend');
const zoneBreak = require('../../src/engine/zonebreak');
const minRiskCost = require('../../src/engine/minriskcost');
const SimBroker = require('../../src/backtest/simbroker');
const carry = require('../../src/strategies/carry');
const {loadFundingSeries, loadFundingRows} = require('../../src/backtest/fundinghistory');
const {writeJsonArray} = require('../../src/backtest/jsonarray');
const trials = require('../../src/backtest/trials');
// V01c: a run on an instrument the venue does not list (ETH-PERPETUAL) carries its own spec and deposit
const {loadInstrumentSpec, validateSpec} = require('../../src/backtest/instruments');
const holdout = require('../../src/backtest/holdout');
// Deribit dated futures (issue #410, docs/dated-futures.md): a config with `datedFutures` replays their continuous
// series
const datedRun = require('../../src/backtest/datedrun');
// CME futures (issue #458, docs/futures-run.md): a config with `cmeFutures` replays one root's continuous series
const futuresRun = require('../../src/backtest/futuresrun');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MINUTE_MS = 60000;
// `zones` is the trading engine (TradingLogic); `tsmom` the time-series momentum benchmark (docs/benchmark-tsmom.md)
// `carry` the funding-carry benchmark (docs/benchmark-carry.md)
const STRATEGIES = ['zones', 'tsmom', 'carry'];
// The benchmarks: one daily decision each, their own parameter block under the strategy's name
const BENCHMARKS = {tsmom: tsmom, carry: carry};
// Entry and exit parameters a run may set (T23); missing keys take the engine defaults
const EXIT_KEYS = ['exitRules', 'exitPlan', 'trailMode', 'entryMode', 'stopBufferTicks', 'stopBufferAtr'];
// Exit keys written into the normalised config and the engine parameters only when set and not the default (V08a)
const OPTIONAL_EXIT_KEYS = ['timeStopBars', 'partialTarget'];
// The value of each optional exit key that means off, the same as a missing key (V08a, V08b)
const OPTIONAL_EXIT_OFF = {timeStopBars: 0, partialTarget: null};
// Entry filters (variants, each off by default and absent from the normalised config when off)
const GATE_KEYS = ['slowTrendGate', 'fundingFilter', 'minRiskCostMultiple', 'metaLabel'];
// Sizing keys written into the normalised config and the engine parameters only when set (V09)
const OPTIONAL_SIZING_KEYS = ['riskSizing'];
// The `ota` score mode's parameters (issue #445, docs/plans/ota-core-alignment.md section 7): written into the
// normalised config and the engine parameters only when set, so a config without them hashes as before. They are
// refused unless `scoreMode` is 'ota' (anywhere else they would change the hash and nothing else).
const OPTIONAL_OTA_KEYS = ['otaLimitMinScore', 'otaConfirmMinScore', 'otaTimeMaxBars', 'otaProfitFullR',
    'otaProfitPartR', 'otaStackGapFraction'];
const ZONE_ONLY_KEYS = ['timeframes', 'contextRules', 'zoneDetection', 'freshnessRules', 'scoringRules', 'scoreMode',
    'sizingMode', 'marketSetup'].concat(EXIT_KEYS, OPTIONAL_EXIT_KEYS, GATE_KEYS,
    OPTIONAL_SIZING_KEYS, OPTIONAL_OTA_KEYS);
const BROKER_KEYS = ['fillRule', 'penetrateTicks', 'slippageTicks', 'sameBarMode', 'restingGapFill', 'makerFee',
    'takerFee', 'fundingRate8h'];
// Every key the run command accepts. A test requires each one to be classified as tunable or fixed for a walk-forward
// candidate (TUNABLE_KEYS and FIXED_KEYS in src/backtest/walkforward.js); add a new key there too. A key that changes
// the market, data, costs, funding, account, sizing or strategy is FIXED; only a zones rule, filter, entry or exit
// parameter is TUNABLE. The tests 'every accepted run config key is classified' and 'every classified key is accepted
// by the run command' (__tests__/backtest.walkforward.unit.test.js) enforce it; update the walk-forward doc too.
// `family` and `purpose` describe the trial and stay out of the normalised config and its hash.
// `instrumentSpec` and `startingEquity` are handled by normaliseSpecConfig.
const RUN_CONFIG_KEYS = Object.freeze([
    'instrument', 'venue', 'data', 'from', 'to', 'timeframes', 'broker', 'startingEquityBTC',
    'contextRules', 'zoneDetection', 'freshnessRules', 'scoringRules', 'scoreMode', 'sizingMode', 'marketSetup',
    'zoneTradeMode', 'family', 'purpose', 'strategy', 'tsmom', 'fundingHistory', 'carry', 'instrumentSpec',
    'startingEquity', 'datedFutures', 'cmeFutures',
].concat(EXIT_KEYS, OPTIONAL_EXIT_KEYS, GATE_KEYS, OPTIONAL_SIZING_KEYS, OPTIONAL_OTA_KEYS));

function usage() {
    return 'Usage: npm run backtest -- --config <file.json> [--out <dir>] [--run-id <name>] [--quiet] ' +
        '[--writer <name>] [--allow-dirty] [--no-report]';
}

function parseArgs(argv) {
    const args = {out: 'runs', quiet: false};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--config') args.config = argv[++i];
        else if (a === '--out') args.out = argv[++i];
        else if (a === '--run-id') args.runId = argv[++i];
        else if (a === '--quiet') args.quiet = true;
        else if (a === '--writer') args.writer = argv[++i];
        else if (a === '--allow-dirty') args.allowDirty = true;
        else if (a === '--no-report') args.report = false;
        else if (a === '--help' || a === '-h') args.help = true;
        else throw new Error(`Unknown argument ${a}. ${usage()}`);
    }
    return args;
}

/** Epoch ms from an ISO date ("2024-01-01"), a date-time with Z or an offset, or epoch ms. */
function parseTime(value, label) {
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(ms) || ms % MINUTE_MS !== 0) {
        throw new Error(`Config ${label} must be a UTC date, a date-time on a whole minute, or epoch ms`);
    }
    if (typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(value) && !/(Z|[+-]\d{2}:\d{2})$/.test(value)) {
        throw new Error(`Config ${label} must name its time zone (Z or an offset), or be a date only`);
    }
    return ms;
}

/**
 * Validate a config object and fill in defaults.
 *
 * `strategy` picks what is replayed: `zones` (default) or `tsmom`. A `zones` config normalises to exactly what it
 * did before the key existed (no `strategy` field), so its config hash and every output are unchanged.
 * @param {Object} raw
 * @param {boolean} [futures]  set only by normaliseFuturesConfig, which passes venue `cme` after its own checks
 * @returns {Object} the normalised config that the run uses and hashes
 */
function normaliseConfig(raw, futures = false) {
    if (!raw || typeof raw !== 'object') throw new Error('Config must be a JSON object');
    if (raw.cmeFutures !== undefined) return normaliseFuturesConfig(raw);
    if (raw.venue === 'cme' && !futures) throw new Error("Config venue 'cme' needs cmeFutures (docs/futures-run.md)");
    if (raw.datedFutures !== undefined) return normaliseDatedConfig(raw);
    if (raw.instrumentSpec !== undefined || raw.startingEquity !== undefined) return normaliseSpecConfig(raw);
    for (const key of Object.keys(raw)) {
        if (!RUN_CONFIG_KEYS.includes(key)) throw new Error(`Unknown config key ${key}`);
    }
    if (raw.zoneTradeMode !== undefined && raw.strategy !== undefined && raw.strategy !== 'zones') {
        throw new Error('Config zoneTradeMode applies to the zones strategy only');
    }
    if (!raw.data || typeof raw.data.manifest !== 'string') throw new Error('Config data.manifest is required');
    const venue = raw.venue || 'deribit';
    if (!HistoricalDataConnector.VENUES[venue]) throw new Error(`Unknown venue ${venue}`);
    const from = parseTime(raw.from, 'from');
    const to = parseTime(raw.to, 'to');
    if (!(from < to)) throw new Error('Config from must be before to');
    const broker = Object.assign({}, raw.broker || {});
    for (const key of Object.keys(broker)) {
        if (!BROKER_KEYS.includes(key)) throw new Error(`Unknown broker setting ${key}`);
    }
    const equity = raw.startingEquityBTC === undefined ? 1 : raw.startingEquityBTC;
    if (!(typeof equity === 'number' && equity > 0)) throw new Error('Config startingEquityBTC must be above 0');
    const strategy = raw.strategy === undefined ? 'zones' : raw.strategy;
    if (!STRATEGIES.includes(strategy)) {
        throw new Error(`Config strategy must be one of ${STRATEGIES.join(', ')}`);
    }
    if (raw.fundingHistory !== undefined && typeof raw.fundingHistory !== 'string') {
        throw new Error('Config fundingHistory must be the path of a funding.csv file');
    }
    const funding = raw.fundingHistory === undefined ? {} : {fundingHistory: raw.fundingHistory};
    const common = {
        instrument: raw.instrument || 'BTC-PERPETUAL',
        venue: venue,
        data: {manifest: raw.data.manifest},
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
    };
    if (strategy !== 'carry' && raw.carry !== undefined) {
        throw new Error('Config carry applies to the carry strategy only');
    }
    if (strategy === 'carry') return normaliseCarry(raw, common, broker, equity, funding);
    if (strategy === 'tsmom') {
        for (const key of ZONE_ONLY_KEYS) {
            if (raw[key] !== undefined) throw new Error(`Config ${key} applies to the zones strategy only`);
        }
        return Object.assign({strategy: strategy}, common, {broker: broker, startingEquityBTC: equity,
            tsmom: tsmom.resolveParams(raw.tsmom === undefined ? {} : raw.tsmom)}, funding);
    }
    if (raw.tsmom !== undefined) throw new Error('Config tsmom applies to the tsmom strategy only');
    const contextRules = raw.contextRules === undefined ? 'spec' : raw.contextRules;
    if (!CONTEXT_RULES.includes(contextRules)) {
        throw new Error(`Config contextRules must be one of ${CONTEXT_RULES.join(', ')}`);
    }
    const zoneDetection = raw.zoneDetection === undefined ? 'spec' : raw.zoneDetection;
    if (!ZONE_DETECTIONS.includes(zoneDetection)) {
        throw new Error(`Config zoneDetection must be one of ${ZONE_DETECTIONS.join(', ')}`);
    }
    const freshnessRules = raw.freshnessRules === undefined ? 'spec' : raw.freshnessRules;
    if (!FRESHNESS_RULES.includes(freshnessRules)) {
        throw new Error(`Config freshnessRules must be one of ${FRESHNESS_RULES.join(', ')}`);
    }
    const scoringRules = raw.scoringRules === undefined ? 'spec' : raw.scoringRules;
    if (!SCORING_RULES.includes(scoringRules)) {
        throw new Error(`Config scoringRules must be one of ${SCORING_RULES.join(', ')}`);
    }
    const scoreMode = raw.scoreMode === undefined ? 'threshold' : raw.scoreMode;
    if (!SCORE_MODES.includes(scoreMode)) {
        throw new Error(`Config scoreMode must be one of ${SCORE_MODES.join(', ')}`);
    }
    const sizingMode = raw.sizingMode === undefined ? 'spec' : raw.sizingMode;
    if (!SIZING_MODES.includes(sizingMode)) {
        throw new Error(`Config sizingMode must be one of ${SIZING_MODES.join(', ')}`);
    }
    const marketSetup = raw.marketSetup === undefined ? 'spec' : raw.marketSetup;
    if (!MARKET_SETUPS.includes(marketSetup)) {
        throw new Error(`Config marketSetup must be one of ${MARKET_SETUPS.join(', ')}`);
    }
    const exitParams = {};
    for (const key of EXIT_KEYS) {
        exitParams[key] = raw[key] === undefined ? DEFAULT_PARAMS[key] : raw[key];
    }
    // timeStopBars 0 is off, the same as a missing key: left out, so the config hash does not change
    // (partialTarget null likewise)
    for (const key of OPTIONAL_EXIT_KEYS) {
        if (raw[key] !== undefined && raw[key] !== OPTIONAL_EXIT_OFF[key]) exitParams[key] = raw[key];
    }
    try {
        exits.assertExitRules(Object.assign({}, DEFAULT_PARAMS, exitParams), true);
    } catch (e) {
        throw new Error(`Config ${e.message}`);
    }
    // The ota parameters (issue #445): only the ones set, and only under scoreMode 'ota'
    const otaParams = {};
    for (const key of OPTIONAL_OTA_KEYS) {
        if (raw[key] === undefined) continue;
        if (scoreMode !== 'ota') throw new Error(`Config ${key} needs scoreMode 'ota'`);
        otaParams[key] = raw[key];
    }
    // `scoreMode: 'ota'` (issue #421) needs the spec scoring, freshness and exit rules and refuses Plan #2 (P21), and
    // its parameters are checked as at start-up: refuse it here, at the config, rather than when the replay builds
    // its engine
    try {
        assertScoringRules(createParams({scoringRules: scoringRules, scoreMode: scoreMode,
            freshnessRules: freshnessRules, ...exitParams, ...otaParams}), true);
    } catch (e) {
        throw new Error(`Config ${e.message}`);
    }
    // Variant V03 (docs/variant-zone-break.md): written only when break_retest, so a reversal config hashes as master
    let zoneMode;
    try {
        zoneMode = zoneBreak.configEntry(raw.zoneTradeMode);
        zoneBreak.assertZoneTradeMode(Object.assign({}, DEFAULT_PARAMS, exitParams, {sizingMode: sizingMode},
            zoneMode));
    } catch (e) {
        throw new Error(`Config ${e.message}`);
    }
    // riskSizing (V09): every setting written out; a missing key is fixed-fraction sizing and stays out of the hash
    const sizingParams = {};
    if (raw.riskSizing !== undefined) {
        try {
            sizingParams.riskSizing = resolveRiskSizing(raw.riskSizing);
        } catch (e) {
            throw new Error(`Config ${e.message}`);
        }
        if (sizingMode !== 'spec') throw new Error("Config riskSizing needs sizingMode 'spec'");
    }
    const timeframes = resolveTimeframes(raw.timeframes || 'daily', marketSetup);
    // The slow-trend gate (docs/variant-slow-trend.md) is written only when on, so an 'off' config hashes as master
    try {
        slowTrend.assertSlowTrendGate({slowTrendGate: raw.slowTrendGate}, timeframes);
    } catch (e) {
        throw new Error(`Config ${e.message}`);
    }
    const gate = slowTrend.isOn(raw) ? {slowTrendGate: 'on'} : {};
    return Object.assign(common, {
        timeframes: timeframes,
        broker: broker,
        startingEquityBTC: equity,
        contextRules: contextRules,
        zoneDetection: zoneDetection,
        freshnessRules: freshnessRules,
        scoringRules: scoringRules,
        scoreMode: scoreMode,
        sizingMode: sizingMode,
        marketSetup: marketSetup,
    }, exitParams, sizingParams, funding, zoneMode,
    gate, otaParams,
    normaliseFundingFilter(raw),
    normaliseMinRiskCost(raw),
    normaliseMetaLabel(raw));
}

/**
 * A config for the continuous series of Deribit dated futures (issue #410, docs/dated-futures.md): `datedFutures:
 * {root}` names the folder the fetcher wrote the contracts to (default `data/deribit`) and replaces `data`. The zones
 * strategy only, with the settings that hold on a back-adjusted series: the filters that read a price ratio, funding or
 * a volatility of returns, and the legacy sizing, are refused; dated futures have no funding. The rest is validated by
 * the ordinary path, so every other key means what it means for the perpetual. The normalised config has no `data`
 * and no `instrumentSpec`: the instrument is `BTC-DATED` and its spec is the dated contracts' (datedrun.js).
 */
function normaliseDatedConfig(raw) {
    const d = raw.datedFutures;
    if (d === null || typeof d !== 'object' || Array.isArray(d)) {
        throw new Error('Config datedFutures must be an object: {root: <folder of the fetched contracts>}');
    }
    for (const key of Object.keys(d)) {
        if (key !== 'root') throw new Error(`Unknown datedFutures setting ${key}`);
    }
    const root = d.root === undefined ? datedRun.DEFAULT_ROOT : d.root;
    if (typeof root !== 'string' || root === '') throw new Error('Config datedFutures.root must be a folder path');
    for (const key of Object.keys(raw)) {
        if (!RUN_CONFIG_KEYS.includes(key)) throw new Error(`Unknown config key ${key}`);
    }
    for (const key of ['data', 'instrumentSpec', 'startingEquity']) {
        if (raw[key] !== undefined) {
            throw new Error(`Config datedFutures takes no ${key}: it reads the contracts from datedFutures.root, ` +
                `as the instrument ${datedRun.INSTRUMENT}`);
        }
    }
    if (raw.instrument !== undefined && raw.instrument !== datedRun.INSTRUMENT) {
        throw new Error(`Config datedFutures trades ${datedRun.INSTRUMENT}, not ${raw.instrument}`);
    }
    if (raw.strategy !== undefined && raw.strategy !== 'zones') {
        throw new Error('Config datedFutures runs the zones strategy only');
    }
    if (raw.fundingHistory !== undefined || (raw.broker && raw.broker.fundingRate8h)) {
        throw new Error('Config datedFutures has no funding: dated futures pay none');
    }
    for (const key of GATE_KEYS.concat(OPTIONAL_SIZING_KEYS)) {
        if (raw[key] !== undefined) {
            throw new Error(`Config ${key} is not supported on a dated-futures series (docs/dated-futures.md)`);
        }
    }
    if (raw.sizingMode !== undefined && raw.sizingMode !== 'spec') {
        throw new Error("Config datedFutures sizes with sizingMode 'spec' only: legacy sizing reads the adjusted " +
            'price');
    }
    const {datedFutures, ...rest} = raw;
    const config = normaliseConfig(Object.assign(rest, {data: {manifest: datedRun.INSTRUMENT},
        instrument: datedRun.INSTRUMENT}));
    delete config.data;
    return Object.assign(config, {datedFutures: {root: root}});
}

/**
 * A config for one CME futures root (issue #458, docs/futures-run.md): `cmeFutures: {dataset, root, feePerSideUsd}`
 * names the converted dataset folder, the root (ES, NQ, GC) and the fee in USD per contract per side, and replaces
 * `data`. `startingEquity` is the deposit in USD and `broker.slippageTicks` must be given: the costs come from the
 * config, never from a default (the pre-registered values are in futuresrun.js PREREGISTERED_COSTS). The zones
 * strategy only, with the same refusals as a dated-futures series, plus the broker's rate fees and funding.
 */
function normaliseFuturesConfig(raw) {
    const f = raw.cmeFutures;
    if (f === null || typeof f !== 'object' || Array.isArray(f)) {
        throw new Error('Config cmeFutures must be an object: {dataset, root, feePerSideUsd}');
    }
    for (const key of Object.keys(f)) {
        if (!['dataset', 'root', 'feePerSideUsd'].includes(key)) throw new Error(`Unknown cmeFutures setting ${key}`);
    }
    if (typeof f.dataset !== 'string' || f.dataset === '') {
        throw new Error('Config cmeFutures.dataset must be the folder of the converted CME dataset');
    }
    if (!futuresRun.ROOTS.includes(f.root)) {
        throw new Error(`Config cmeFutures.root must be one of ${futuresRun.ROOTS.join(', ')}`);
    }
    if (!(typeof f.feePerSideUsd === 'number' && Number.isFinite(f.feePerSideUsd) && f.feePerSideUsd >= 0)) {
        throw new Error('Config cmeFutures.feePerSideUsd must be the fee in USD per contract per side, 0 or more');
    }
    for (const key of Object.keys(raw)) {
        if (!RUN_CONFIG_KEYS.includes(key)) throw new Error(`Unknown config key ${key}`);
    }
    for (const key of ['data', 'datedFutures', 'instrumentSpec', 'startingEquityBTC', 'fundingHistory']) {
        if (raw[key] !== undefined) throw new Error(`Config cmeFutures takes no ${key} (docs/futures-run.md)`);
    }
    const instrument = futuresRun.instrumentOf(f.root);
    if (raw.instrument !== undefined && raw.instrument !== instrument) {
        throw new Error(`Config cmeFutures root ${f.root} trades ${instrument}, not ${raw.instrument}`);
    }
    if (raw.venue !== undefined && raw.venue !== 'cme') throw new Error('Config cmeFutures trades on venue cme');
    if (raw.strategy !== undefined && raw.strategy !== 'zones') {
        throw new Error('Config cmeFutures runs the zones strategy only');
    }
    const broker = raw.broker || {};
    for (const key of ['makerFee', 'takerFee', 'fundingRate8h']) {
        if (broker[key] !== undefined) {
            throw new Error(`Config cmeFutures takes no broker.${key}: fees are cmeFutures.feePerSideUsd per ` +
                'contract per side, and futures pay no funding');
        }
    }
    if (!(Number.isFinite(broker.slippageTicks) && broker.slippageTicks >= 0)) {
        throw new Error('Config cmeFutures needs broker.slippageTicks, the slippage in ticks (0 or more)');
    }
    for (const key of GATE_KEYS.concat(OPTIONAL_SIZING_KEYS)) {
        if (raw[key] !== undefined) {
            throw new Error(`Config ${key} is not supported on a futures series (docs/futures-run.md)`);
        }
    }
    if (raw.sizingMode !== undefined && raw.sizingMode !== 'spec') {
        throw new Error("Config cmeFutures sizes with sizingMode 'spec' only");
    }
    const equity = raw.startingEquity;
    if (!(typeof equity === 'number' && Number.isFinite(equity) && equity > 0)) {
        throw new Error('Config cmeFutures needs startingEquity, the deposit in USD, above 0');
    }
    const {cmeFutures, startingEquity, ...rest} = raw;
    const config = normaliseConfig(Object.assign(rest, {data: {manifest: instrument}, instrument: instrument,
        venue: 'cme'}), true);
    delete config.data;
    delete config.startingEquityBTC;
    return Object.assign(config, {cmeFutures: {dataset: f.dataset, root: f.root, feePerSideUsd: f.feePerSideUsd},
        startingEquity: equity});
}

/**
 * The meta-label filter (V07, docs/variant-meta-label.md): `{metaLabel: 'on'}` when on, else nothing, so an absent or
 * 'off' setting hashes as before. It filters the reversal trades only.
 */
function normaliseMetaLabel(raw) {
    if (raw.metaLabel !== undefined && !metaLabel.MODES.includes(raw.metaLabel)) {
        throw new Error(`Config metaLabel must be one of ${metaLabel.MODES.join(', ')}`);
    }
    if (!metaLabel.isOn(raw)) return {};
    if (raw.zoneTradeMode === 'break_retest') {
        throw new Error("Config metaLabel 'on' filters the reversal trades only: not with zoneTradeMode " +
            "'break_retest'");
    }
    return {metaLabel: 'on'};
}

/**
 * The funding-decile filter (docs/variant-funding-decile.md): `{fundingFilter: 'on'}` when on, else nothing, so an
 * absent or 'off' filter hashes as before. It reads `fundingHistory`, so it is refused without one.
 */
function normaliseFundingFilter(raw) {
    try {
        fundingFilter.assertMode(raw);
    } catch (e) {
        throw new Error(`Config ${e.message}`);
    }
    if (!fundingFilter.isOn(raw)) return {};
    if (raw.fundingHistory === undefined) {
        throw new Error("Config fundingFilter 'on' needs fundingHistory: the filter reads the funding file");
    }
    // The filter vetoes the reversal entries of determineTrades; break_retest (V03) takes none, so it would never act
    if (zoneBreak.isOn(raw)) {
        throw new Error("Config fundingFilter 'on' applies to the reversal zone entries; zoneTradeMode break_retest " +
            'has none');
    }
    return {fundingFilter: 'on'};
}

/**
 * The cost-aware minimum risk (V13, docs/variant-min-risk-cost.md): `{minRiskCostMultiple: N}` when on, else nothing,
 * so an absent or null setting hashes as before.
 */
function normaliseMinRiskCost(raw) {
    const n = raw.minRiskCostMultiple;
    if (n === undefined || n === null) return {};
    if (!(typeof n === 'number' && Number.isFinite(n) && n > 0)) {
        throw new Error('Config minRiskCostMultiple must be null (off) or a number above 0');
    }
    // The filter sits on the reversal trades (TradingLogic.determineTrades); V03's break trades would pass unfiltered
    if (raw.zoneTradeMode === 'break_retest') {
        throw new Error('Config minRiskCostMultiple filters the reversal trades only: not with zoneTradeMode ' +
            "'break_retest'");
    }
    return {minRiskCostMultiple: n};
}

/**
 * A config with its own instrument spec (V01c): `instrumentSpec` is the path of a fetched `instrument.json` (or the
 * spec object itself) and `startingEquity` the deposit in the spec's settlement currency (default 1). The normalised
 * config is the plain one without `startingEquityBTC`, plus the loaded spec and the deposit, so the spec's contents
 * are in the config hash. A config without these keys never comes here and normalises exactly as before.
 */
function normaliseSpecConfig(raw) {
    if (raw.instrumentSpec === undefined) {
        throw new Error('Config startingEquity needs instrumentSpec (a run on a venue instrument uses ' +
            'startingEquityBTC)');
    }
    if (raw.startingEquityBTC !== undefined) {
        throw new Error('Config with instrumentSpec gives startingEquity, in the settlement currency, not ' +
            'startingEquityBTC');
    }
    const spec = typeof raw.instrumentSpec === 'string' ? loadInstrumentSpec(raw.instrumentSpec) :
        validateSpec(raw.instrumentSpec, 'Config instrumentSpec');
    const instrument = raw.instrument || 'BTC-PERPETUAL';
    if (spec.name !== instrument) throw new Error(`Config instrumentSpec is for ${spec.name}, not ${instrument}`);
    if (!spec.inverse) throw new Error(`Config instrumentSpec ${spec.name} is linear; only inverse contracts replay`);
    const amount = raw.startingEquity === undefined ? 1 : raw.startingEquity;
    if (!(typeof amount === 'number' && Number.isFinite(amount) && amount > 0)) {
        throw new Error('Config startingEquity must be above 0');
    }
    const rest = Object.assign({}, raw);
    delete rest.instrumentSpec;
    delete rest.startingEquity;
    const config = normaliseConfig(rest);
    if (config.sizingMode === 'legacy' && spec.settlementCurrency !== 'BTC') {
        throw new Error(`Config sizingMode legacy sizes from the BTC account; ${spec.name} settles in ` +
            `${spec.settlementCurrency}`);
    }
    delete config.startingEquityBTC;
    return Object.assign(config, {instrumentSpec: Object.assign({}, spec), startingEquity: amount});
}

/** The carry benchmark's config: its own parameters and the funding file it reads as its signal. */
function normaliseCarry(raw, common, broker, equity, funding) {
    for (const key of ZONE_ONLY_KEYS) {
        if (raw[key] !== undefined) throw new Error(`Config ${key} applies to the zones strategy only`);
    }
    if (raw.tsmom !== undefined) throw new Error('Config tsmom applies to the tsmom strategy only');
    if (raw.fundingHistory === undefined) {
        throw new Error('Config fundingHistory is required for the carry strategy: funding is its signal');
    }
    return Object.assign({strategy: 'carry'}, common, {broker: broker, startingEquityBTC: equity,
        carry: carry.resolveParams(raw.carry === undefined ? {} : raw.carry)}, funding);
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Data provenance: the manifest's sha256 and the sha256 of every CSV file the run loaded. */
function dataHashes(manifestPath, loadedFiles) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const files = {};
    for (const name of loadedFiles) {
        files[name] = manifest.files[name].sha256;
    }
    return {manifest: manifestPath, manifest_sha256: sha256File(manifestPath), files: files};
}

function defaultRunId(configHash) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    return `${stamp}-${configHash.slice(0, 8)}`;
}

/** Checks a run id; `.` and `..` and names starting with a dot are refused, so a run cannot leave `out`. */
function checkRunId(id) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(id)) {
        throw new Error('Run id may hold only letters, digits, ".", "_" and "-", and may not start with "."');
    }
    return id;
}

/**
 * Create the run folder. Run ids are never reused: an existing folder is refused, so an earlier run's
 * outputs are never overwritten.
 */
function createRunDir(out, id) {
    fs.mkdirSync(out, {recursive: true});
    const dir = path.join(out, id);
    try {
        fs.mkdirSync(dir);
    } catch (error) {
        if (error.code === 'EEXIST') {
            throw new Error(`Run directory ${dir} already exists; pick another --run-id`);
        }
        throw error;
    }
    return dir;
}

/**
 * The engine parameters the config sets (every `legacy` or `spec` mode switch). The replay passes exactly this to the
 * engine, and the trial record writes it out over the defaults, so the record cannot miss a switch.
 */
function engineParams(config) {
    return {contextRules: config.contextRules, zoneDetection: config.zoneDetection,
        freshnessRules: config.freshnessRules, scoringRules: config.scoringRules, scoreMode: config.scoreMode,
        sizingMode: config.sizingMode, marketSetup: config.marketSetup, instrument: config.instrument,
        ...Object.fromEntries(EXIT_KEYS.map((key) => [key, config[key]])),
        ...Object.fromEntries(OPTIONAL_EXIT_KEYS.filter((key) => config[key] !== undefined)
            .map((key) => [key, config[key]])),
        ...zoneBreak.configEntry(config.zoneTradeMode),
        ...(config.slowTrendGate ? {slowTrendGate: config.slowTrendGate} : {}),
        ...(config.fundingFilter ? {fundingFilter: config.fundingFilter} : {}),
        ...(config.metaLabel ? {metaLabel: config.metaLabel} : {}),
        ...Object.fromEntries(OPTIONAL_SIZING_KEYS.filter((key) => config[key] !== undefined)
            .map((key) => [key, config[key]])),
        ...Object.fromEntries(OPTIONAL_OTA_KEYS.filter((key) => config[key] !== undefined)
            .map((key) => [key, config[key]])),
        ...minRiskCostParams(config)};
}

/**
 * V13: N and the fees and slippage the simulated broker will charge, from the same resolved settings
 * (`resolveCosts`), so the filter and the broker cannot disagree. Nothing when the setting is off.
 */
function minRiskCostParams(config) {
    if (config.minRiskCostMultiple === undefined) return {};
    const costs = resolveCosts(config);
    return minRiskCost.runParams(config.minRiskCostMultiple, costs.broker, costs.instrument_spec,
        SimBroker.DEFAULT_FEES);
}

/** The SimBroker settings a config resolves to, written out so the trial record does not rely on defaults. */
function resolveCosts(config) {
    const b = config.broker;
    const pick = (key, fallback) => (b[key] !== undefined ? b[key] : fallback);
    const venue = HistoricalDataConnector.VENUES[config.venue];
    const spec = config.cmeFutures ? futuresRun.runSpec(config.cmeFutures.root) : config.datedFutures ?
        datedRun.datedRunSpec() : (config.instrumentSpec || venue.instruments.find(i => i.name === config.instrument));
    return {
        broker: {
            fillRule: pick('fillRule', 'trade_through'), penetrateTicks: pick('penetrateTicks', 2),
            slippageTicks: pick('slippageTicks', 2), sameBarMode: pick('sameBarMode', 'pessimistic'),
            restingGapFill: pick('restingGapFill', 'limit'),
            // null: the instrument's own commission applies (instrument_spec)
            makerFee: pick('makerFee', null), takerFee: pick('takerFee', null), fundingRate8h: pick('fundingRate8h', 0),
            // A futures run charges a fee in USD per contract per side, on every fill
            ...(config.cmeFutures ? {feePerSideUsd: config.cmeFutures.feePerSideUsd} : {}),
        },
        startingEquityBTC: config.startingEquityBTC,
        ...(config.cmeFutures ? {startingEquity: config.startingEquity, settlementCurrency: 'USD'} : {}),
        ...(config.instrumentSpec ? {startingEquity: config.startingEquity,
            settlementCurrency: config.instrumentSpec.settlementCurrency} : {}),
        instrument_spec: spec ? JSON.parse(JSON.stringify(spec)) : null,
    };
}

function timeframePreset(timeframes) {
    for (const name of Object.keys(PRESETS)) {
        const p = PRESETS[name];
        if (p.HTF === timeframes.HTF && p.ITF === timeframes.ITF && p.LTF === timeframes.LTF) return name;
    }
    return 'custom';
}

const posixRelative = (from, to) => path.relative(from, to).split(path.sep).join('/');
const isInside = (root, file) => {
    const rel = path.relative(root, file);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** The deepest folder that holds every file in `files` (all absolute); null when there are none. */
function commonFolder(files) {
    if (files.length === 0) return null;
    const parts = files.map(f => path.dirname(f).split(path.sep));
    let n = parts[0].length;
    for (const p of parts) {
        let i = 0;
        while (i < n && i < p.length && p[i] === parts[0][i]) i++;
        n = i;
    }
    return parts[0].slice(0, n).join(path.sep) || path.sep;
}

/**
 * The config as the trial record stores it: the two path settings (`data.manifest`, `fundingHistory`) made relative,
 * so a record never carries the folder layout of the machine that wrote it. A relative path is kept as it is. An
 * absolute path inside the repo becomes relative to the repo. Any other absolute path becomes relative to the data
 * root: `dataRoot` when given, else the deepest folder that holds every such file (so a manifest and its funding
 * file keep their places next to each other). A path that is outside the data root stays absolute, and the ledger
 * then refuses the record. The hash is of the config as it was run, so for a run given absolute paths it is not the
 * hash of this copy; the manifest and funding hashes in the record are what identify the data.
 */
function portableConfig(config, dataRoot) {
    if (config.cmeFutures) {
        const folder = portableDatedConfig({datedFutures: {root: config.cmeFutures.dataset}}, dataRoot);
        return Object.assign({}, config, {cmeFutures: Object.assign({}, config.cmeFutures,
            {dataset: folder.datedFutures.root})});
    }
    if (config.datedFutures) return portableDatedConfig(config, dataRoot);
    const files = [config.data.manifest, config.fundingHistory].filter(p => typeof p === 'string');
    const outside = files.filter(p => path.isAbsolute(p) && !isInside(REPO_ROOT, p));
    const root = dataRoot ? path.resolve(dataRoot) : commonFolder(outside);
    const portable = (p) => {
        if (typeof p !== 'string' || !path.isAbsolute(p)) return p;
        if (isInside(REPO_ROOT, p)) return posixRelative(REPO_ROOT, p);
        return root && isInside(root, p) ? posixRelative(root, p) : p;
    };
    const data = Object.assign({}, config.data, {manifest: portable(config.data.manifest)});
    const out = Object.assign({}, config, {data: data});
    if (config.fundingHistory !== undefined) out.fundingHistory = portable(config.fundingHistory);
    return out;
}

/** The dated-futures folder as the trial record stores it: relative to the repo, or to `dataRoot`, as above. */
function portableDatedConfig(config, dataRoot) {
    const folder = config.datedFutures.root;
    let root = folder;
    if (path.isAbsolute(folder)) {
        const base = isInside(REPO_ROOT, folder) ? REPO_ROOT :
            (dataRoot ? path.resolve(dataRoot) : path.dirname(folder));
        root = isInside(base, folder) ? posixRelative(base, folder) : folder;
    }
    return Object.assign({}, config, {datedFutures: Object.assign({}, config.datedFutures, {root: root})});
}

/** The first epoch ms a dated-futures run loads: the replay start less the engine's warm-up. */
function datedLoadFrom(config) {
    return warmupStart(Date.parse(config.from), config.timeframes);
}

/** A futures run's load range: `loadFrom` and `need`, the engine's warm-up start (futuresrun.js loadRange). */
function futuresLoadRange(config) {
    return futuresRun.loadRange(warmupStart(Date.parse(config.from), config.timeframes,
        HistoricalDataConnector.VENUES.cme));
}

/** What the `started` trial record carries about a run (docs/eval-trials.md). Reads the data manifest only. */
function trialInput(config, configHash, runId, meta) {
    let dataHash;
    let files = {};
    if (config.cmeFutures) {
        // The dataset manifest and the contract manifests the range reads (no bars); a range that reaches the futures
        // holdout is refused first
        const read = futuresRun.provenance({dataset: config.cmeFutures.dataset, root: config.cmeFutures.root,
            from: futuresLoadRange(config).loadFrom, to: Date.parse(config.to)});
        dataHash = read.manifest_sha256;
        files = read.files;
    } else if (config.datedFutures) {
        // The contracts the range reads: checked against the holdout before a manifest is opened
        const from = datedLoadFrom(config);
        datedRun.assertResearchRange(from, Date.parse(config.to));
        const read = datedRun.provenance({root: config.datedFutures.root, from: from, to: Date.parse(config.to)});
        dataHash = read.manifest_sha256;
        files = read.files;
    } else {
        const manifestText = fs.readFileSync(config.data.manifest);
        const manifest = JSON.parse(manifestText.toString('utf8'));
        for (const name of Object.keys(manifest.files || {})) files[name] = manifest.files[name].sha256;
        dataHash = crypto.createHash('sha256').update(manifestText).digest('hex');
    }
    const bench = BENCHMARKS[config.strategy];
    const isBench = bench !== undefined;
    // A benchmark has its own parameters (every one written out by normaliseConfig) and one daily decision
    const params = isBench ? Object.assign({strategy: config.strategy}, config[config.strategy]) :
        createParams(engineParams(config));
    const timeframes = isBench ? {decision: bench.TIMEFRAME} : config.timeframes;
    const costs = resolveCosts(config);
    return {
        family: meta.family, purpose: meta.purpose, runId: runId, config: portableConfig(config, meta.dataRoot),
        configHash: configHash,
        paramHash: hashJson({instrument: config.instrument, venue: config.venue, timeframes: timeframes,
            params: params, costs: costs}),
        params: params, instrument: config.instrument, venue: config.venue, from: config.from, to: config.to,
        timeframes: timeframes, timeframePreset: isBench ? 'custom' : timeframePreset(config.timeframes), costs: costs,
        // The funding file changes results too, so its hash is recorded beside the bars' (docs/benchmark-tsmom.md)
        data: Object.assign({manifest_sha256: dataHash,
            files: files}, config.fundingHistory ? {funding_sha256: sha256File(config.fundingHistory)} : {}),
    };
}

/** The committed copy of the ledger to hold the working files to: HEAD's, when the real ledger is in use. */
function committedReference(trial) {
    if (trial.reference !== undefined) return trial.reference;
    if (trial.trialsDir !== undefined || trial.git !== undefined) return null;
    try {
        return trials.readRefFiles('HEAD');
    } catch (error) {
        return null;
    }
}

/** Metrics summary of a finished run for the `finished` record; never throws. */
function summariseRun(dir, config) {
    try {
        const {generateReport} = require('../../src/backtest/report');
        const {trades, daily, risk} = generateReport(dir);
        const window = {from_ms: Date.parse(config.from), to_ms: Date.parse(config.to)};
        const metrics = trials.summariseReturns(trades, window);
        // The weekly return on equity (issue #163, docs/eval-trials.md): for every run with daily equity points
        metrics.weekly_return = daily ? trials.summariseEquityReturns(daily.returns, window, daily.currency) : null;
        if (!daily) metrics.weekly_return_error = risk.reason;
        return {metrics: metrics, metricsError: null, trades: trades};
    } catch (error) {
        return {metrics: null, metricsError: `${error.name || 'Error'}: ${error.message}`};
    }
}

/**
 * Run a backtest from a normalised config and write runs/<id>/. The run id is checked first. Then the trial ledger
 * (docs/eval-trials.md): the trial is checked, the folder created, and a `started` record written, all before any
 * data is read or any bar replayed. `options.trial` is required: {family, purpose, writer, allowDirty, trialsDir}
 * (a run without a trial is refused: there is no way to turn the ledger off). A run that fails after the folder
 * exists leaves `error.json` in it (error, simulated time reached, bars replayed), a `failed` record in the ledger,
 * and re-throws. A run that ends writes a `finished` record; if that write cannot happen, the trial stays
 * `started`, which counts as abandoned. `report: false` skips the report, so the trial carries no metrics.
 * @returns {Promise<{dir: string, manifest: Object}>}
 */
async function runFromConfig(config, {out = 'runs', runId, log = () => {}, evalDir, trial, report = true,
    now = () => new Date()} = {}) {
    const configHash = hashJson(config);
    const id = checkRunId(runId || defaultRunId(configHash));
    if (!trial) {
        throw new trials.TrialError('A backtest needs a trial for the trial ledger (family, purpose): there is no ' +
            'run without one', 'NO_TRIAL');
    }
    const input = trialInput(config, configHash, id, trial);
    const ledgerOptions = {trialsDir: trial.trialsDir, writer: trial.writer, git: trial.git,
        allowDirty: trial.allowDirty, reference: committedReference(trial)};
    trials.preflight(input, ledgerOptions);
    const dir = createRunDir(out, id);
    const began = process.hrtime.bigint();
    const handle = trials.startTrial(input, Object.assign({time: now()}, ledgerOptions));
    const trialInfo = {trial_id: handle.trialId, writer: handle.writer, family: trial.family};
    // The manifest's git field is the state the trial record holds, read before the `started` line was written
    const git = {commit: handle.record.git.commit, dirty: handle.record.git.dirty};
    const state = {connector: null, replayed: 0};
    try {
        const result = await replay(config, configHash, id, dir, state, {log, evalDir, trialInfo, git});
        const {metrics, metricsError, trades} = report ? summariseRun(dir, config) :
            {metrics: null, metricsError: null};
        const summary = result.manifest.summary;
        trials.finishTrial(handle, {
            ledgerSha256: result.manifest.ledger_sha256,
            wallSeconds: Number(process.hrtime.bigint() - began) / 1e9,
            summary: {bars_replayed: summary.bars_replayed, fills: summary.fills,
                order_requests: summary.order_requests, refusals: summary.refusals},
            metrics: metrics, metricsError: report ? metricsError : 'report skipped (--no-report)',
            halt: result.result.halt,
        }, {time: now()});
        return Object.assign(result, {trades: trades || null});
    } catch (error) {
        const failure = {
            run_id: id,
            trial: trialInfo,
            error: {name: error.name || 'Error', message: error.message},
            simulated_time: state.connector ? new Date(state.connector.clock.now()).toISOString() : null,
            bars_replayed: state.replayed,
            config: config,
            config_sha256: configHash,
        };
        fs.writeFileSync(path.join(dir, 'error.json'), JSON.stringify(failure, null, 2) + '\n');
        try {
            trials.failTrial(handle, {error: error, barsReplayed: state.replayed}, {time: now()});
        } catch (ledgerError) {
            // The trial stays `started` and counts as abandoned. Say so, and keep the original error.
            log(`Could not write the failed record for trial ${handle.trialId}: ${ledgerError.message}`);
        }
        throw error;
    }
}

/**
 * Every check of a run that can be made without writing anything (V01c): the run id, the trial (family, writer,
 * clean tree, the ledger verifies and extends the committed copy), a free run folder, an instrument the venue lists
 * or a spec, the holdout guard over the whole load range (warm-up included) and the data manifest reaching back to
 * the warm-up start. The portfolio command runs it for every leg before the first replay, so a bad later leg cannot
 * leave the earlier ones run and the rest missing. runFromConfig repeats its own checks when it runs. A CME futures
 * run is refused (it is not part of a portfolio) unless `allowFutures` is set, which the doubled-cost command does:
 * its futures check is the trial, the free run folder and the dataset manifests (see below).
 * @returns {{configHash: string, runId: string}}
 */
function checkRun(config, {out = 'runs', runId, evalDir, trial, allowFutures = false} = {}) {
    const configHash = hashJson(config);
    const id = checkRunId(runId || defaultRunId(configHash));
    if (!trial) {
        throw new trials.TrialError('A backtest needs a trial for the trial ledger (family, purpose)', 'NO_TRIAL');
    }
    if (config.datedFutures || (config.cmeFutures && !allowFutures)) {
        throw new Error('A dated-futures or CME futures run is not part of a portfolio: run it with npm run backtest');
    }
    if (config.cmeFutures) {
        // The doubled-cost command re-runs a futures walk-forward's test windows. `trialInput` reads the dataset
        // manifests the range needs (a missing one is refused) and refuses a range that reaches the futures holdout
        // before it opens any of them; the replay repeats the calendar and warm-up checks on the bars.
        trials.preflight(trialInput(config, configHash, id, trial), {trialsDir: trial.trialsDir, writer: trial.writer,
            git: trial.git, allowDirty: trial.allowDirty, reference: committedReference(trial)});
        if (fs.existsSync(path.join(out, id))) {
            throw new Error(`Run directory ${path.join(out, id)} already exists; pick another --run-id`);
        }
        return {configHash, runId: id};
    }
    const venue = HistoricalDataConnector.VENUES[config.venue];
    if (!config.instrumentSpec && !venue.instruments.some(i => i.name === config.instrument)) {
        throw new Error(`Instrument ${config.instrument} is not listed for venue ${config.venue}: give ` +
            'instrumentSpec, the instrument.json the fetcher wrote next to the data (docs/data.md)');
    }
    trials.preflight(trialInput(config, configHash, id, trial), {trialsDir: trial.trialsDir, writer: trial.writer,
        git: trial.git, allowDirty: trial.allowDirty, reference: committedReference(trial)});
    if (fs.existsSync(path.join(out, id))) {
        throw new Error(`Run directory ${path.join(out, id)} already exists; pick another --run-id`);
    }
    const replayFrom = Date.parse(config.from);
    const bench = BENCHMARKS[config.strategy];
    const loadFrom = bench !== undefined ? bench.warmupStart(replayFrom, config[config.strategy], venue) :
        warmupStart(replayFrom, config.timeframes, venue);
    holdout.assertRangeAllowed({from: loadFrom, to: Date.parse(config.to), purpose: 'research'}, {evalDir});
    const manifest = JSON.parse(fs.readFileSync(config.data.manifest, 'utf8'));
    const starts = Object.values(manifest.files || {}).map(f => f.from_ms).filter(Number.isFinite);
    const first = Number.isFinite(manifest.first_bar_ms) ? manifest.first_bar_ms :
        (starts.length ? Math.min(...starts) : Infinity);
    if (first > loadFrom) {
        throw new HistoricalDataConnector.WarmupError(`Warm-up data too short: the run needs 1-minute data from ` +
            `${new Date(loadFrom).toISOString()}, the data manifest starts at ` +
            `${Number.isFinite(first) ? new Date(first).toISOString() : 'nowhere'}`);
    }
    return {configHash, runId: id};
}

/** The `data` section of a futures run's manifest: the dataset manifest's sha256 and the files read. */
function futuresData(config, loadFrom, replayTo, connector) {
    const read = futuresRun.provenance({dataset: config.cmeFutures.dataset, root: config.cmeFutures.root,
        from: loadFrom, to: replayTo});
    return {manifest: config.cmeFutures.dataset, manifest_sha256: read.manifest_sha256, files: read.files,
        contracts: read.contracts, loaded_from: new Date(loadFrom).toISOString(), bars_loaded: connector.store.length,
        manifest_gaps: 0};
}

/** The `data` section of a dated-futures run's manifest: what was read, by contract. */
function datedData(config, loadFrom, replayTo, connector) {
    const read = datedRun.provenance({root: config.datedFutures.root, from: loadFrom, to: replayTo});
    return {manifest: config.datedFutures.root, manifest_sha256: read.manifest_sha256, files: read.files,
        contracts: read.contracts, loaded_from: new Date(loadFrom).toISOString(),
        bars_loaded: connector.store.length, manifest_gaps: read.manifest_gaps};
}

/**
/**
 * A CME futures run stops on any order price off the root's tick grid (issue #495): an entry, stop or target the
 * broker refused for its price, or a stop edit it refused the same way. The engine rounds with the root's tick
 * (docs/futures-run.md, "Tick grid"), so a refusal means a price path that skips it; scoring the run would hide
 * the trades it did not take. requests.json and rejections.json are on disk by then; no manifest is written.
 */
function assertOnGrid(refusals, root, tickSize) {
    const count = refusals.by_reason.off_grid + refusals.off_grid_stop_edits;
    if (count === 0) return;
    throw new futuresRun.FuturesRunError(`${count} order price(s) off the ${root} tick grid (${tickSize}) were ` +
        `refused: ${refusals.entry_by_reason.off_grid} entry order(s), ` +
        `${refusals.by_reason.off_grid - refusals.entry_by_reason.off_grid} other order(s), ` +
        `${refusals.off_grid_stop_edits} stop edit(s); see rejections.json and requests.json`, 'OFF_GRID');
}

/**
 * Replay a config and write its run folder: `replayInMemory`, then `writeReplay`. Unchanged in what it writes: a run
 * stopped off the tick grid (`OFF_GRID`) still leaves its records and no manifest.
 */
async function replay(config, configHash, id, dir, state, options) {
    let replayed;
    try {
        replayed = await replayInMemory(config, configHash, id, state, options);
    } catch (error) {
        if (error.records) writeRecords(dir, error.records);
        throw error;
    }
    return writeReplay(dir, replayed);
}

/**
 * Replay a config without writing anything (issue #441: the futures holdout command keeps every trade in memory until
 * its record exists). Returns {manifest, result}; `writeReplay` writes the run folder from it. An `OFF_GRID` error
 * carries the run's records as `error.records`, for `replay` to write.
 */
async function replayInMemory(config, configHash, id, state, {log, evalDir, trialInfo, git}) {
    const replayFrom = Date.parse(config.from);
    const replayTo = Date.parse(config.to);
    const venue = HistoricalDataConnector.VENUES[config.venue];
    const bench = BENCHMARKS[config.strategy];
    const isBench = bench !== undefined;
    const cme = config.cmeFutures !== undefined;
    const range = cme ? futuresLoadRange(config) : null;
    const loadFrom = cme ? range.loadFrom : isBench ? bench.warmupStart(replayFrom, config[config.strategy], venue) :
        warmupStart(replayFrom, config.timeframes, venue);
    // How far back the data must reach: the load start, or for futures the engine's warm-up start (futuresrun.js)
    const need = cme ? range.need : loadFrom;

    const started = process.hrtime.bigint();
    const broker = Object.assign({}, config.broker, {depositBTC: config.startingEquityBTC});
    if (config.instrumentSpec) {
        Object.assign(broker, {depositBTC: undefined,
            deposits: {[config.instrumentSpec.settlementCurrency]: config.startingEquity}});
    }
    const dated = config.datedFutures !== undefined;
    let funding = null;
    let signalRows = null;
    let filterRows = null;
    let connector;
    if (cme) {
        // CME futures: bars only through the futures read guard, never with an approval id (futuresrun.js)
        connector = futuresRun.prepare({dataset: config.cmeFutures.dataset, root: config.cmeFutures.root,
            loadFrom: loadFrom, replayFrom: replayFrom, replayTo: replayTo,
            timeframes: [config.timeframes.HTF, config.timeframes.ITF, config.timeframes.LTF], broker: config.broker,
            feePerSideUsd: config.cmeFutures.feePerSideUsd, equityUsd: config.startingEquity,
            scoreMode: config.scoreMode}).connector;
    } else if (dated) {
        // Dated futures: the engine reads the adjusted series, the broker the held contract's bars. The loader gets
        // the root and the range only: `evalDir` is for tests and is not forwarded (docs/dated-futures.md)
        connector = datedRun.prepare({root: config.datedFutures.root, loadFrom: loadFrom, replayFrom: replayFrom,
            replayTo: replayTo, timeframes: [config.timeframes.HTF, config.timeframes.ITF, config.timeframes.LTF],
            broker: broker}).connector;
    } else {
        if (config.fundingHistory) {
            // Funding is accounting, not a signal: the series is read for the replay range only, through the guard
            funding = loadFundingSeries({file: config.fundingHistory, from: replayFrom, to: replayTo, evalDir});
            broker.fundingSeries = funding.series;
        }
        // The carry benchmark reads funding as its signal: the raw rows from its look-back on, through the same guard
        signalRows = config.strategy === 'carry' ? loadFundingRows({file: config.fundingHistory,
            from: carry.fundingFrom(replayFrom, config.carry), to: replayTo, evalDir}) : null;
        // The funding-decile filter (V04) reads the raw rows from its window back, through the same guard
        filterRows = config.fundingFilter ? loadFundingRows({file: config.fundingHistory,
            from: fundingFilter.fundingFrom(replayFrom), to: replayTo, evalDir}) : null;
        connector = new HistoricalDataConnector({
            instrument: config.instrument,
            instrumentSpec: config.instrumentSpec,
            venue: venue,
            timeframes: isBench ? [bench.TIMEFRAME] :
                [config.timeframes.HTF, config.timeframes.ITF, config.timeframes.LTF],
            replayFrom: replayFrom,
            data: {manifestPath: config.data.manifest, from: loadFrom, to: replayTo},
            holdout: {purpose: 'research'},
            evalDir: evalDir,
            broker: broker,
        });
    }
    state.connector = connector;
    if (connector.dataStart > need) {
        throw new HistoricalDataConnector.WarmupError(`Warm-up data too short: the run needs 1-minute data from ` +
            `${new Date(need).toISOString()}, the data starts at ` +
            `${Number.isFinite(connector.dataStart) ? new Date(connector.dataStart).toISOString() : 'nowhere'}`);
    }
    // Provenance is read before the replay, so a bad manifest entry fails before any work is done
    const data = cme ? futuresData(config, loadFrom, replayTo, connector) :
        dated ? datedData(config, loadFrom, replayTo, connector) :
        Object.assign(dataHashes(config.data.manifest, connector.store.meta.files), {
            loaded_from: new Date(loadFrom).toISOString(),
            bars_loaded: connector.store.length,
            manifest_gaps: connector.store.meta.manifestGaps,
        }, funding ? {funding: {file: config.fundingHistory, sha256: sha256File(config.fundingHistory),
            rows_used: funding.rows,
            first: funding.first_ms === null ? null : new Date(funding.first_ms).toISOString(),
            end: funding.last_ms === null ? null : new Date(funding.last_ms).toISOString(),
            ...(signalRows ? {signal_rows: signalRows.length, signal_from: new Date(carry.fundingFrom(replayFrom,
                config.carry)).toISOString()} : {}),
            ...(filterRows ? {filter_rows: filterRows.length, filter_from: new Date(fundingFilter.fundingFrom(
                replayFrom)).toISOString()} : {})}} : {});
    const loaded = process.hrtime.bigint();
    log(`Loaded ${connector.store.length} 1-minute bars (warm-up from ${new Date(loadFrom).toISOString()})`);

    let lastLog = 0;
    const strategyOptions = config.strategy === 'carry' ? {
        engineFactory: (c, {onDecision}) => new carry.CarryStrategy(c, {params: config.carry, onDecision,
            fundingRows: signalRows}),
    } : isBench ? {
        engineFactory: (c, {onDecision}) => new tsmom.TsmomStrategy(c, {params: config.tsmom, onDecision}),
    } : {
        timeframes: config.timeframes,
        params: engineParams(config),
        ...(filterRows ? {fundingRows: filterRows} : {}),
    };
    const result = await runBacktest(Object.assign(strategyOptions, {
        connector: connector,
        replayTo: replayTo,
        onBar: ({index}) => {
            state.replayed = index;
            if (index - lastLog >= 10000) {
                lastLog = index;
                log(`Replayed ${index} bars`);
            }
        },
    }));
    const finished = process.hrtime.bigint();

    const tickSize = connector.broker.getInstrumentSpec(connector.instrument).tickSize;
    const refusals = refusalCounts({rejections: result.rejections, requests: result.requests, tickSize});
    if (cme) {
        try {
            assertOnGrid(refusals, config.cmeFutures.root, tickSize);
        } catch (error) {
            throw Object.assign(error, {records: result});
        }
    }

    const replaySeconds = Number(finished - loaded) / 1e9;
    const manifest = {
        run_id: id,
        trial: trialInfo,
        created_at: new Date().toISOString(),
        config: config,
        config_sha256: configHash,
        data: data,
        git: git,
        ...(dated ? {dated: datedRun.summarise(connector)} : {}),
        ...(cme ? {futures: Object.assign(futuresRun.summarise(connector), config.scoreMode === 'ota' ?
            {gap_setups: result.engine.gapStats} : {})} : {}),
        ledger_sha256: result.ledgerHash,
        requests_sha256: hashJson(result.requests),
        rejections_sha256: hashJson(result.rejections),
        decisions_sha256: hashJson(result.decisions),
        summary: {
            bars_replayed: result.barsReplayed,
            order_requests: result.requests.filter(r => r.method === 'placeOrder').length,
            decisions: result.decisions.length,
            fills: result.ledger.filter(e => e.type === 'fill').length,
            // Repeat closes the connector accepted without a new order (docs/backtest.md, "Known limits")
            closes_already_pending: result.requests.filter(r => r.method === 'closeOpenPosition' &&
                r.args[1] === 'already pending').length,
            // Order refusals by reason (issue #495, docs/backtest.md "Refused orders")
            refusals: refusals,
            // A futures run: the orders whose price the connector rounded to the tick, by part of the bracket (#528)
            ...(cme ? {rounded: Object.assign({}, connector.rounded)} : {}),
            // The zone-pair queue rules of the zone strategy (issue #193): brackets dropped for a stale score,
            // queued brackets replaced, decisions not queued because the pair had a bracket on the exchange
            zone_pair_queue: typeof result.engine.getZonePairCounts === 'function' ?
                result.engine.getZonePairCounts() : undefined,
            account: result.account,
        },
        timing: {
            load_seconds: Number(loaded - started) / 1e9,
            replay_seconds: replaySeconds,
            bars_per_second: replaySeconds > 0 ? result.barsReplayed / replaySeconds : null,
        },
        decisions: config.strategy === 'carry' ? 'decisions.json holds one record per daily decision of the carry ' +
            'benchmark (funding rows and coverage of the look-back, annualised funding, direction, equity, current ' +
            'and target position, action); requests.json holds every order call it made.' :
            isBench ? 'decisions.json holds one record per daily decision of the tsmom benchmark (returns, ' +
            'signs, blend, realised volatility, weight, equity, current and target position, action); requests.json ' +
            'holds every order call it made.' :
            'decisions.json holds the facts of each bracket the engine queued (zone, timeframe, odds ' +
            'enhancers, curve, trend); requests.json holds every order call it made.',
    };
    return {manifest, result};
}

/** The ledger and the order, rejection and decision records of a replay. */
function writeRecords(dir, result) {
    // The bytes of JSON.stringify(ledger) + '\n', written in pieces: a multi-year ledger is too long for one string
    writeJsonArray(path.join(dir, 'ledger.json'), result.ledger);
    fs.writeFileSync(path.join(dir, 'requests.json'), JSON.stringify(result.requests) + '\n');
    fs.writeFileSync(path.join(dir, 'rejections.json'), JSON.stringify(result.rejections) + '\n');
    fs.writeFileSync(path.join(dir, 'decisions.json'), JSON.stringify(result.decisions) + '\n');
}

/** Write a replay's run folder: the records, then the manifest. */
function writeReplay(dir, {manifest, result}) {
    writeRecords(dir, result);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return {dir, manifest, result};
}

/** `overrides.trial` (tests only) replaces trial settings such as the ledger folder; the command has no flag for it. */
async function main(argv, overrides = {}) {
    const args = parseArgs(argv);
    if (args.help) {
        console.log(usage());
        return 0;
    }
    if (!args.config) throw new Error(usage());
    const raw = JSON.parse(fs.readFileSync(args.config, 'utf8'));
    const config = normaliseConfig(raw);
    const log = args.quiet ? () => {} : (m) => console.log(`[backtest] ${m}`);
    const trial = Object.assign({family: raw.family, purpose: raw.purpose, writer: args.writer,
        allowDirty: args.allowDirty}, overrides.trial);
    const {dir, manifest} = await runFromConfig(config, {out: args.out, runId: args.runId, log, trial,
        report: args.report !== false});
    console.log(`[backtest] Wrote ${dir}: ${manifest.summary.bars_replayed} bars, ${manifest.summary.fills} fills, ` +
        `ledger sha256 ${manifest.ledger_sha256}, trial ${manifest.trial.trial_id}`);
    return 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error) => {
            console.error(`[backtest] ${error.name || 'Error'}: ${error.message}`);
            process.exit(1);
        }
    );
}

module.exports = {main, parseArgs, normaliseConfig, runFromConfig, parseTime, checkRunId, resolveCosts, engineParams,
    portableConfig, STRATEGIES, trialInput, replay, replayInMemory, writeReplay, createRunDir, RUN_CONFIG_KEYS};
module.exports.checkRun = checkRun;
module.exports.summariseRun = summariseRun;
