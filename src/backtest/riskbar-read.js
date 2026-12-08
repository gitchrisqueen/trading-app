/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The inputs of the risk-based bar (src/backtest/riskbar.js; docs/eval-risk.md), read from runs that already exist: a
 * run folder, a walk-forward folder with its test runs, the doubled-cost result (a twin run, or for a walk-forward the
 * output of issue #173), the log of the command that made the run (for halts), and the bars and funding the
 * `perpetual_long` series needs. Nothing is replayed and no trial is written. Every run folder is checked against the
 * hashes in its manifest (baselines.verifyRunHashes), and bars and funding are read through the holdout guard with
 * purpose `research`, so a range inside the holdout is refused, never read.
 *
 * Every failure to read an input is returned as a reason, so the criterion that needs it fails by name; nothing is
 * left out silently.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HistoricalDataConnector = require('./historicalconnector');
const {resolveSpec} = require('./report');
const {equityPoints, usdView} = require('./riskmetrics');
const futuresRun = require('./futuresrun');
const FD = require('./futuresdaily');
const {verifyRunHashes, readLedger, BaselineError, costSettings, dayOffsetMs, loadHoldFunding, constantLong} =
    require('./baselines');
const {hashJson} = require('./runner');
const {configHash} = require('./walkforward');
const RB = require('./riskbar');

const {RiskBarError} = RB;
const BENCHMARKS = ['tsmom', 'carry'];
const COSTS2X_KIND = 'walkforward-costs2x';
const COSTS2X_VERSION = 1;
const COSTS2X_FOLDER = 'costs2x';
const COSTS2X_FILE = 'costs2x.json';
const JUDGED_DAILY_FILE = 'judged-daily.json';
const COST_KEYS = ['makerFee', 'takerFee', 'slippageTicks'];
const FUTURES_COST_KEYS = ['feePerSideUsd', 'slippageTicks'];
const SAFE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
// A run id or folder name read from a file names one folder: no separator, never "." or ".."
const safeName = (name) => typeof name === 'string' && SAFE_NAME.test(name);

const readJson = (file, what) => {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        throw new RiskBarError(`cannot read ${what} (${file}): ${error.code}`, 'MISSING');
    }
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new RiskBarError(`${what} (${file}) is not JSON: ${error.message}`, 'BAD_JSON');
    }
};

const strategyOf = (config) => config.strategy || 'zones';

/** The slow-trend gate (#97) is in a normalised config only when on (its PR writes nothing when off). */
const slowTrendOn = (config) => !!(config && config.slowTrendGate && config.slowTrendGate !== 'off');

// ---------------------------------------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------------------------------------

/**
 * `baselines.verifyRunHashes` for a futures run, whose data is a dataset folder (`config.cmeFutures.dataset`), not a
 * `data.manifest` file: every hash of the run manifest is checked, and the dataset's top-level manifest against the
 * sha256 the run recorded.
 * @returns {{manifest: Object, ledger: Array}}
 */
function verifyFuturesRun(runDir) {
    const manifest = readJson(path.join(runDir, 'manifest.json'), 'the run manifest');
    if (!manifest.config || !manifest.summary || !manifest.data) {
        throw new BaselineError(`${runDir} is not a finished run: the manifest has no config, summary or data`);
    }
    const {ledger, sha256: ledgerHash} = readLedger(path.join(runDir, 'ledger.json'));
    const requests = readJson(path.join(runDir, 'requests.json'), 'the order record');
    const decisionsFile = path.join(runDir, 'decisions.json');
    const hasDecisions = fs.existsSync(decisionsFile);
    const checks = [['config', () => hashJson(manifest.config), manifest.config_sha256, 'config_sha256'],
        ['ledger.json', () => ledgerHash, manifest.ledger_sha256, 'ledger_sha256'],
        ['requests.json', () => hashJson(requests), manifest.requests_sha256, 'requests_sha256']];
    if (hasDecisions || manifest.decisions_sha256 !== undefined) {
        checks.push(['decisions.json', () => hashJson(readJson(decisionsFile, 'the decision record')),
            manifest.decisions_sha256, 'decisions_sha256']);
    }
    for (const [name, hashOf, expected, key] of checks) {
        if (typeof expected !== 'string') {
            throw new BaselineError(`The manifest has no ${key}: ${name} cannot be verified`);
        }
        const actual = hashOf();
        if (actual !== expected) {
            throw new BaselineError(`${name} does not match the manifest: sha256 ${actual}, manifest ${expected}`);
        }
    }
    let dataHash;
    try {
        const file = path.join(manifest.config.cmeFutures.dataset, 'manifest.json');
        dataHash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch (error) {
        throw new BaselineError(`Cannot read the dataset manifest to verify it (${error.message})`);
    }
    if (dataHash !== manifest.data.manifest_sha256) {
        throw new BaselineError(`The dataset manifest does not match the run: sha256 ${dataHash}, run ` +
            `${manifest.data.manifest_sha256}`);
    }
    return {manifest, ledger};
}

/**
 * A run folder's daily points, its BTC daily returns and, for the carry benchmark, its judged series and USD view.
 * @param {string} runDir
 * @param {{loadHistory: function(Object): Object}} options  the bar loader (evaluate passes the guarded one)
 * @returns {Object} {run_id, manifest, config, strategy, spec, window, offset, bars, points, btc, carry}
 */
function readRun(runDir, options) {
    let checked;
    try {
        const first = readJson(path.join(runDir, 'manifest.json'), 'the run manifest');
        checked = first.config && first.config.cmeFutures ? verifyFuturesRun(runDir) : verifyRunHashes(runDir);
    } catch (error) {
        throw new RiskBarError(`run ${runDir}: ${error.message}`, 'RUN_UNVERIFIED');
    }
    const {manifest, ledger} = checked;
    const config = manifest.config;
    const spec = resolveSpec(config);
    const window = {from_ms: Date.parse(config.from), to_ms: Date.parse(config.to)};
    const offset = dayOffsetMs(config);
    let bars;
    let times;
    if (config.cmeFutures) {
        // A futures run: the held contract's raw bars (the report's marks), and the trade-date closes as daily points
        bars = futuresRun.rawBars({dataset: config.cmeFutures.dataset, root: config.cmeFutures.root,
            loadFrom: Date.parse(manifest.data.loaded_from), from: window.from_ms, to: window.to_ms});
        times = FD.tradeDatePoints(window.from_ms, window.to_ms,
            FD.closesFromBars(bars.time, window.from_ms, window.to_ms));
    } else {
        bars = options.loadHistory({manifestPath: config.data.manifest, from: window.from_ms, to: window.to_ms,
            holdout: {purpose: 'research'}});
    }
    const points = equityPoints({ledger, bars, spec, window, dayOffsetMs: offset, times});
    const segment = {from_ms: window.from_ms, to_ms: window.to_ms, returns: RB.dailyReturns(points)};
    if (times) segment.last_ms = times[times.length - 1];
    const out = {run_id: manifest.run_id, dir: runDir, manifest, config, strategy: strategyOf(config), spec, window,
        offset, bars, points, segment};
    if (out.strategy === 'carry') {
        const first = bars.length ? bars.open[0] : null;
        const judged = RB.judgedReturns(points, first);
        out.carry = {segment: {from_ms: window.from_ms, to_ms: window.to_ms, returns: judged.returns},
            short_days: judged.short_days,
            usd: usdView({ledger, bars, spec, window, dayOffsetMs: offset})};
    }
    return out;
}

/**
 * The doubled-cost twin of a run is the same config with fees and slippage doubled (section 4A: maker, taker and
 * slippage ticks, never funding), and only `family` and `purpose` otherwise allowed to differ.
 * @returns {?string} why it is not the twin, or null
 */
function twinMismatch(original, twin) {
    const a = costSettings(original);
    const b = costSettings(twin);
    const keys = a.linear ? FUTURES_COST_KEYS : COST_KEYS;
    for (const key of keys) {
        if (b[key] !== 2 * a[key]) {
            return `${key} is ${b[key]}, not twice ${a[key]}`;
        }
    }
    const strip = (c) => {
        const copy = JSON.parse(JSON.stringify(c));
        delete copy.family;
        delete copy.purpose;
        for (const key of COST_KEYS) {
            delete copy.broker[key];
        }
        if (copy.cmeFutures) {                      // a futures run's fee is a setting of its own (cmeFutures)
            delete copy.cmeFutures.feePerSideUsd;
        }
        return JSON.stringify(copy);
    };
    return strip(original) === strip(twin) ? null :
        'its config differs from the run\'s in more than family, purpose, fees and slippage';
}

/**
 * The doubled-cost series of a single run: its twin run folder (section 4C, C4).
 * @returns {{btc: ?Object, judged: ?Object, missing: ?string, run_id: ?string}}
 */
function readRunTwin(run, twinDir, options) {
    if (!twinDir) {
        return {btc: null, judged: null, missing: 'no doubled-cost twin run was given (--costs2x)', run_id: null};
    }
    let twin;
    try {
        twin = readRun(twinDir, options);
    } catch (error) {
        return {btc: null, judged: null, missing: `the doubled-cost twin cannot be read: ${error.message}`,
            run_id: null};
    }
    const wrong = twinMismatch(run.config, twin.config);
    if (wrong) {
        return {btc: null, judged: null, missing: `${twinDir} is not the doubled-cost twin of ${run.run_id}: ${wrong}`,
            run_id: twin.run_id};
    }
    return {btc: twin.segment, judged: twin.carry ? twin.carry.segment : null, missing: null, run_id: twin.run_id};
}

// ---------------------------------------------------------------------------------------------------------
// A walk-forward
// ---------------------------------------------------------------------------------------------------------

/**
 * A finished walk-forward folder: its config (checked against the hash in metrics.json), its folds and, for each fold
 * that traded, its test run (whose window must be the fold's test window).
 */
function readWalkForwardFolder(wfDir) {
    const progress = readJson(path.join(wfDir, 'progress.json'), 'the walk-forward progress file');
    if (progress.status !== 'done') {
        throw new RiskBarError(`walk-forward ${wfDir} is not complete (progress status ${progress.status}): ` +
            'section 4 fails an incomplete walk-forward on every criterion', 'INCOMPLETE');
    }
    const config = readJson(path.join(wfDir, 'config.json'), 'the walk-forward config');
    const metrics = readJson(path.join(wfDir, 'metrics.json'), 'the walk-forward metrics');
    const foldsBytes = (() => {
        try {
            return fs.readFileSync(path.join(wfDir, 'folds.json'));
        } catch (error) {
            throw new RiskBarError(`cannot read the walk-forward folds (${wfDir}): ${error.code}`, 'MISSING');
        }
    })();
    const folds = JSON.parse(foldsBytes.toString('utf8'));
    const hash = configHash(config);
    if (hash !== metrics.config_sha256) {
        throw new RiskBarError(`walk-forward ${wfDir}: config.json hashes to ${hash}, metrics.json says ` +
            `${metrics.config_sha256}`, 'HASH_MISMATCH');
    }
    if (!Array.isArray(folds) || folds.length === 0) {
        throw new RiskBarError(`walk-forward ${wfDir} has no folds`, 'NO_FOLDS');
    }
    return {id: path.basename(path.resolve(wfDir)), dir: wfDir, config, config_sha256: hash, folds,
        folds_sha256: crypto.createHash('sha256').update(foldsBytes).digest('hex')};
}

/**
 * Join the test runs of folds into one series, a flat fold adding zero returns (section 4C). `runOf(fold)` gives the
 * run folder of a fold that traded. Returns the BTC series and, when every traded run is the carry benchmark, the
 * judged series.
 */
function joinFolds(folds, runOf, check, options) {
    const btc = [];
    const judged = [];
    const runs = [];
    let offset = null;
    for (const f of folds) {
        const from = Date.parse(f.test_from);
        const to = Date.parse(f.test_to);
        if (f.flat) {
            btc.push({fold: f.fold, flat: true, run_id: null, from_ms: from, to_ms: to, returns: null});
            continue;
        }
        const run = readRun(runOf(f), options);
        if (run.window.from_ms !== from || run.window.to_ms !== to) {
            throw new RiskBarError(`fold ${f.fold}'s test run ${run.run_id} covers ${run.config.from} to ` +
                `${run.config.to}, not the fold's test window ${f.test_from} to ${f.test_to}`, 'WINDOW_MISMATCH');
        }
        // Every run of a walk-forward shares its base's venue (a candidate may not override it), so one boundary
        offset = run.offset;
        check(f, run);
        runs.push(run);
        btc.push({fold: f.fold, flat: false, run_id: run.run_id, from_ms: from, to_ms: to,
            returns: run.segment.returns, last_ms: run.segment.last_ms});
        judged.push(run.carry ? run.carry.segment.returns : null);
    }
    if (offset === null) {
        // Every fold was flat: no run to take the venue's daily boundary from, so take it from the venue of the config
        offset = options.offsetWhenFlat;
    }
    // A flat fold adds zeros at the points a run would have: the venue's daily grid, or a futures window's trade dates
    const flat = (s) => Object.assign({}, s, options.futures ? FD.flatSegment(s.from_ms, s.to_ms) :
        {returns: RB.flatReturns(s.from_ms, s.to_ms, offset)});
    const filled = btc.map(s => (s.flat ? flat(s) : s));
    const series = RB.joinSegments(filled);
    let judgedSeries = null;
    if (runs.length && runs.every(r => r.carry)) {
        let k = 0;
        judgedSeries = RB.joinSegments(filled.map(s => (s.flat ? s : Object.assign({}, s, {returns: judged[k++]}))));
    } else if (runs.some(r => r.carry)) {
        throw new RiskBarError('some test runs are the carry benchmark and some are not', 'MIXED');
    }
    return {series, judged: judgedSeries, runs, offset};
}

/**
 * The walk-forward's joined OOS series (section 4C).
 * @param {string} wfDir
 * @param {{loadHistory: function}} options
 */
function readWalkForward(wfDir, options) {
    const wf = readWalkForwardFolder(wfDir);
    const venueConfig = Object.assign({venue: 'deribit'}, wf.config.base);
    const joined = joinFolds(wf.folds, (f) => {
        if (!f.test || !safeName(f.test.run_id)) {
            throw new RiskBarError(`fold ${f.fold} traded but names no usable test run id`, 'BAD_FOLDS');
        }
        return path.join(wfDir, 'runs', f.test.run_id);
    }, () => {}, Object.assign({}, options, {offsetWhenFlat: dayOffsetMs(venueConfig),
        futures: !!wf.config.base.cmeFutures}));
    return Object.assign(wf, joined, {futures: !!wf.config.base.cmeFutures});
}

/**
 * Where the doubled-cost output of issue #173 (P1) for a walk-forward is: `<walk-forward>/costs2x/<costs2x id>/
 * costs2x.json` (docs/eval-risk.md, "The doubled-cost file"). `explicit` (a costs2x.json file or its folder) wins.
 * Exactly one finished result must exist, or none is used.
 * @returns {{file: ?string, missing: ?string}}
 */
function findCosts2x(wfDir, explicit) {
    if (explicit) {
        const file = fs.existsSync(explicit) && fs.statSync(explicit).isDirectory() ?
            path.join(explicit, COSTS2X_FILE) : explicit;
        return fs.existsSync(file) ? {file, missing: null} :
            {file: null, missing: `the doubled-cost file ${file} does not exist`};
    }
    const root = path.join(wfDir, COSTS2X_FOLDER);
    const found = fs.existsSync(root) ? fs.readdirSync(root).filter(safeName)
        .map(name => path.join(root, name, COSTS2X_FILE)).filter(f => fs.existsSync(f)) : [];
    if (found.length === 0) {
        return {file: null, missing: `no doubled-cost result (issue #173) in ${root}`};
    }
    if (found.length > 1) {
        return {file: null, missing: `${found.length} doubled-cost results in ${root}; pass --costs2x to name one`};
    }
    return {file: found[0], missing: null};
}

/**
 * The doubled-cost series of a walk-forward, from the file issue #173 writes, bound to this walk-forward: its id,
 * config hash and folds.json hash; the same folds, windows, selected candidates and flat folds; and each doubled-cost
 * run checked against its manifest and against its fold's original test run (fees and slippage doubled, nothing else
 * changed).
 * @returns {{btc: ?Object, judged: ?Object, missing: ?string, file: ?string, id: ?string}}
 */
function readWalkForwardCosts2x(wf, explicit, options) {
    const where = findCosts2x(wf.dir, explicit);
    if (!where.file) {
        return {btc: null, judged: null, missing: where.missing, file: null, id: null};
    }
    try {
        const doc = readJson(where.file, 'the doubled-cost file');
        const bad = (why) => { throw new RiskBarError(`${where.file}: ${why}`, 'COSTS2X_MISMATCH'); };
        if (doc.kind !== COSTS2X_KIND || doc.version !== COSTS2X_VERSION) {
            bad(`kind ${doc.kind} version ${doc.version}, expected ${COSTS2X_KIND} version ${COSTS2X_VERSION}`);
        }
        if (doc.status !== 'done') bad(`status ${doc.status}, not done`);
        if (!safeName(doc.id)) bad('it names no usable id');
        const w = doc.walkforward || {};
        if (w.id !== wf.id || w.config_sha256 !== wf.config_sha256 || w.folds_sha256 !== wf.folds_sha256) {
            bad('it is bound to another walk-forward (id, config_sha256 or folds_sha256 differ)');
        }
        if (!doc.costs || doc.costs.funding_doubled !== false) bad('costs.funding_doubled must be false (section 4A)');
        if (!Array.isArray(doc.folds) || doc.folds.length !== wf.folds.length) {
            bad('its folds are not the walk-forward\'s');
        }
        const byFold = new Map(doc.folds.map(f => [f.fold, f]));
        const folds = wf.folds.map(f => {
            const d = byFold.get(f.fold);
            if (!d || d.test_from !== f.test_from || d.test_to !== f.test_to || !!d.flat !== !!f.flat ||
                (d.selected || null) !== (f.selected || null) ||
                (!f.flat && d.source_run_id !== f.test.run_id)) {
                bad(`fold ${f.fold} differs from the walk-forward (window, flat, selected candidate or source run)`);
            }
            if (!f.flat && !safeName(d.run_id)) bad(`fold ${f.fold} names no usable run id`);
            return Object.assign({}, f, {costs2x: d});
        });
        const dir = path.dirname(where.file);
        const sources = new Map(wf.runs.map(r => [r.run_id, r]));
        const joined = joinFolds(folds, (f) => path.join(dir, 'runs', f.costs2x.run_id), (f, run) => {
            const d = f.costs2x;
            if (run.manifest.ledger_sha256 !== d.ledger_sha256 ||
                !run.manifest.trial || run.manifest.trial.trial_id !== d.trial_id) {
                bad(`fold ${f.fold}: run ${run.run_id} is not the run the file names (ledger hash or trial id)`);
            }
            const wrong = twinMismatch(sources.get(f.test.run_id).config, run.config);
            if (wrong) bad(`fold ${f.fold}: run ${run.run_id} is not its test run at doubled costs: ${wrong}`);
        }, Object.assign({}, options, {offsetWhenFlat: wf.offset, futures: wf.futures}));
        return {btc: joined.series, judged: joined.judged, missing: null, file: where.file, id: doc.id};
    } catch (error) {
        return {btc: null, judged: null, missing: `the doubled-cost result cannot be used: ${error.message}`,
            file: where.file, id: null};
    }
}

// ---------------------------------------------------------------------------------------------------------
// Halts and the perpetual_long series
// ---------------------------------------------------------------------------------------------------------

/**
 * The halt record (section 1) of a target, from the log of the command that made it. The benchmarks do not use the
 * engine, so no risk limit applies to them; for them a missing log is not a failure.
 */
function readHalts(logFile, target) {
    if (!logFile) {
        return target.benchmark ? {applies: false, halts: [], training_halts: [],
            reason: 'the benchmark does not use the engine, so no risk limit applies (section 1)'} :
            {applies: true, halts: null, training_halts: [], reason: 'no log of the run command was given (--run-log)'};
    }
    let text;
    try {
        text = fs.readFileSync(logFile, 'utf8');
    } catch (error) {
        return {applies: true, halts: null, training_halts: [],
            reason: `cannot read the log ${logFile}: ${error.code}`};
    }
    return Object.assign({applies: true, log: logFile}, RB.haltsFromLog(text, target));
}

/**
 * The `perpetual_long` series of section 4D over the series' span, at its daily points: a constant coin-margined long
 * of 1x the starting equity at the first open (rounded down to the contract size), bought at the first open plus the
 * slippage at the taker fee, funding from the run's history, marked at each daily point and never sold. This is
 * baselines.constantLong at leverage 1.
 * @param {Object} run       one run of the series (its config, manifest and costs; a walk-forward's test runs share
 *                           them)
 * @param {Object} series    the strategy's series {from_ms, to_ms, returns}
 * @param {Object} options   {loadHistory, bars}: `bars` when the run's own bars already cover the span
 */
function perpetualLong(run, series, options) {
    const config = run.config;
    const window = {from_ms: series.from_ms, to_ms: series.to_ms};
    const bars = options.bars || options.loadHistory({manifestPath: config.data.manifest, from: window.from_ms,
        to: window.to_ms, holdout: {purpose: 'research'}});
    if (bars.length < 1) {
        throw new RiskBarError('the span holds no bars to price the perpetual_long series', 'NO_BARS');
    }
    const settings = costSettings(config);
    const funding = loadHoldFunding(config, run.manifest, window);
    const times = [series.from_ms].concat(series.returns.map(x => x.time));
    const long = constantLong({bars, settings, equity: config.startingEquityBTC, leverage: 1, times, funding});
    return {
        series: {from_ms: window.from_ms, to_ms: window.to_ms, returns: RB.dailyReturns(long.points)},
        info: {definition: 'section 4D: a constant coin-margined long of 1x the starting equity at the first open, ' +
            'rounded down to the contract size, bought at the first open plus the slippage at the taker fee, ' +
            'funding from the run\'s history, marked at each daily point in BTC and never sold ' +
            '(baselines.constantLong at leverage 1)',
        notional_usd: long.notional_usd, entry_price: long.entry_price, fees_coin: long.fees_coin,
        funding_coin: long.funding_coin, funding_source: config.fundingHistory ? 'history' :
            (settings.fundingRate8h !== 0 ? 'constant_rate' : 'none'), funding_file_sha256: funding.file_sha256},
    };
}

// ---------------------------------------------------------------------------------------------------------
// The whole evaluation
// ---------------------------------------------------------------------------------------------------------

/**
 * Write `<runDir>/judged-daily.json` (RB.judgedDailyDoc) and nothing else: temp file in the same folder, then a hard
 * link to the final name, which fails when the name exists, so a file is never replaced, not even by a writer that
 * got there between the check and the link. Identical bytes already there are left as they are.
 * @returns {'written'|'unchanged'}
 * @throws {RiskBarError} when a different file is there, or the folder cannot be written
 */
function writeJudgedDaily(runDir, doc) {
    const file = path.join(runDir, JUDGED_DAILY_FILE);
    const bytes = Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8');
    const same = () => {
        try {
            if (fs.readFileSync(file).equals(bytes)) return true;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            return null;
        }
        throw new RiskBarError(`${file} already exists and differs from the judged series of this run; it is ` +
            'never overwritten', 'EXISTS');
    };
    if (same()) return 'unchanged';
    const tmp = path.join(runDir, `.${JUDGED_DAILY_FILE}.${process.pid}.tmp`);
    try {
        fs.writeFileSync(tmp, bytes, {flag: 'wx'});
        fs.linkSync(tmp, file);
        return 'written';
    } catch (error) {
        if (error.code === 'EEXIST' && same()) return 'unchanged';
        if (error instanceof RiskBarError) throw error;
        throw new RiskBarError(`cannot write ${file}: ${error.code}`, 'WRITE');
    } finally {
        fs.rmSync(tmp, {force: true});
    }
}

/** Every criterion failed for one reason: the target itself could not be read. */
function unreadable(reason) {
    const fail = (id) => ({id, value: null, pass: false, reason: `not computable: ${reason}`});
    return {definitions: RB.DEFINITIONS, error: reason, criteria: ['C1', 'C2', 'C3', 'C4'].map(fail),
        passes_c: false, d: {applies: null, reason: 'the target could not be read', D1: fail('D1')}, passes: false};
}

/**
 * Read a run or a walk-forward and compute the bar.
 * @param {Object} input
 * @param {string} [input.run]          a run folder
 * @param {string} [input.walkforward]  a walk-forward folder
 * @param {string} [input.costs2x]      the doubled-cost twin run (for a run) or costs2x.json (for a walk-forward)
 * @param {string} [input.runLog]       the log of the command that made the run or walk-forward
 * @param {function} [input.loadHistory]
 * @returns {Object} the result of riskbar.riskBar plus `target`, `doubled_cost`, `halts`
 */
function evaluate(input) {
    const options = {loadHistory: input.loadHistory || HistoricalDataConnector.loadHistory};
    const kind = input.walkforward ? 'walkforward' : 'run';
    const where = input.walkforward || input.run;
    let main;
    try {
        if (input.walkforward && input.run) {
            throw new RiskBarError('give a run or a walk-forward, not both', 'BAD_ARGS');
        }
        if (!where) throw new RiskBarError('no run or walk-forward was given', 'BAD_ARGS');
        if (kind === 'run') {
            const run = readRun(where, options);
            main = {run, runs: [run], series: Object.assign(RB.joinSegments([Object.assign({run_id: run.run_id},
                run.segment)])), judged: run.carry ? RB.joinSegments([run.carry.segment]) : null,
            config: run.config, id: run.run_id, config_sha256: run.manifest.config_sha256};
        } else {
            const wf = readWalkForward(where, options);
            main = {wf, runs: wf.runs, series: wf.series, judged: wf.judged, config: wf.config.base, id: wf.id,
                config_sha256: wf.config_sha256};
        }
    } catch (error) {
        return Object.assign({target: {kind, path: where || null}}, unreadable(error.message));
    }
    const strategies = Array.from(new Set(main.runs.map(r => r.strategy)));
    const strategy = strategies.length === 1 ? strategies[0] : strategyOf(main.config);
    const benchmark = BENCHMARKS.includes(strategy);
    const isCarry = strategy === 'carry';

    let doubled;
    if (kind === 'run') {
        doubled = readRunTwin(main.run, input.costs2x, options);
    } else {
        doubled = readWalkForwardCosts2x(main.wf, input.costs2x, options);
    }
    const halts = readHalts(input.runLog, {kind, id: main.id, configSha256: main.config_sha256, benchmark});

    const configs = main.runs.map(r => r.config).concat(kind === 'walkforward' ?
        [main.wf.config.base].concat(main.wf.config.candidates.map(c => c.overrides)) : []);
    const dApplies = strategy === 'tsmom' || configs.some(slowTrendOn);
    const d = {applies: dApplies, reason: dApplies ?
        (strategy === 'tsmom' ? 'a tsmom candidate (section 4D)' : 'the slow-trend gate, issue #97 (section 4D)') :
        (isCarry ? 'the carry benchmark: its judged series holds no BTC exposure, so there is no buy-and-hold to ' +
            'beat (section 4D)' : 'section 4D applies to the tsmom candidates and the slow-trend gate only'),
    hold: null, holdInfo: null, missing: null};
    if (dApplies) {
        try {
            if (main.runs.length === 0) {
                throw new RiskBarError('no test run: every fold was flat', 'NO_RUN');
            }
            const own = kind === 'run' ? {bars: main.run.bars} : {};
            const p = perpetualLong(main.runs[0], main.series, Object.assign({}, options, own));
            d.hold = p.series;
            d.holdInfo = p.info;
        } catch (error) {
            d.missing = error.message;
        }
    }
    let carry = null;
    if (isCarry) {
        carry = {judged: main.judged, judgedDoubled: doubled.judged, short_days: main.runs.reduce((a, r) =>
            a + r.carry.short_days, 0), usd: kind === 'run' ? main.run.carry.usd :
            'per test run in each run\'s own metrics.json (usd_view)'};
    }
    const result = RB.riskBar({btc: main.series, btcDoubled: doubled.btc, carry, doubledMissing: doubled.missing,
        halts, d});
    const out = Object.assign({target: {kind, path: where, id: main.id, config_sha256: main.config_sha256, strategy}},
        result, {doubled_cost: {source: kind === 'run' ? 'twin run' : 'issue #173 doubled-cost file',
            path: input.costs2x || doubled.file || null, run_id: doubled.run_id || null, id: doubled.id || null,
            missing: doubled.missing}, halts});
    if (isCarry && kind === 'run') {
        // Not enumerable: the series the bar judged, for the command to write; never part of the risk document
        Object.defineProperty(out, 'judgedDaily', {value: RB.judgedDailyDoc(main.run.run_id,
            main.run.manifest.ledger_sha256, main.judged.returns)});
    }
    return out;
}

module.exports = {
    readRun, readRunTwin, twinMismatch, readWalkForwardFolder, readWalkForward, findCosts2x, readWalkForwardCosts2x,
    readHalts, perpetualLong, evaluate, unreadable, slowTrendOn, writeJudgedDaily,
    JUDGED_DAILY_FILE,
    COSTS2X_KIND, COSTS2X_VERSION, COSTS2X_FOLDER, COSTS2X_FILE,
};
