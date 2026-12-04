/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Helpers for the end-to-end lookahead test (issue #88, docs/eval-code.md "Lookahead test").
//
// The property: bars and funding rows that lie in the future of a cut time T must not change anything a run emitted
// before T. The helpers run the real run command (scripts/backtest/run.js runFromConfig: the connector, the
// aggregator, the simulated broker, the strategy and the report glue) on synthetic data written to disk, once on the
// original data, once on data changed from T on, and once on data that simply ends at T, and compare what came out.
//
// The reference for "before T" is the TRUNCATED run: its data and its replay end at T, so it contains exactly the
// records a correct harness can produce from information that existed before T. A perturbed or full-length run
// must start with exactly those records. That is exact where a time comparison is not: an order request dated T may
// be the answer to a fill on bar T (clock T, step (b) of the run loop) or the answer to the bar that closed at T
// (step (d)); only the truncated run, which never sees bar T, tells them apart.
//
// Nothing here is reachable from the run command: the leaky stand-ins live in the test file.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {normaliseConfig, runFromConfig} = require('../../scripts/backtest/run');
const {generateReport, resolveSpec} = require('../../src/backtest/report');
const {equityPoints} = require('../../src/backtest/riskmetrics');
const HistoricalDataConnector = require('../../src/backtest/historicalconnector');
const {CSV_HEADER} = require('../../src/backtest/barstore');
const {hashJson} = require('../../src/backtest/runner');
const {HEADER: FUNDING_HEADER} = require('../../src/backtest/fundinghistory');

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// What a clean working tree looks like to the trial ledger: the runs write their ledger to a temporary folder
const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const half = (x) => Math.round(x * 2) / 2;

/** A temporary folder for the data files, the run folders and the trial ledgers of one test file. */
class Workspace {
    constructor() {
        this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookahead-'));
        this.count = 0;
    }

    /** A new, empty folder inside the workspace. */
    folder(prefix) {
        const folder = path.join(this.dir, `${prefix}-${++this.count}`);
        fs.mkdirSync(folder);
        return folder;
    }

    cleanup() {
        fs.rmSync(this.dir, {recursive: true, force: true});
    }
}

/** Write 1-minute bars as a store the run command loads (bars.csv and manifest.json). Returns the manifest path. */
function writeStore(folder, bars) {
    const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
        .join('\n') + '\n';
    fs.writeFileSync(path.join(folder, 'bars.csv'), csv);
    const manifest = path.join(folder, 'manifest.json');
    fs.writeFileSync(manifest, JSON.stringify({resolution: '1', files: {'bars.csv': {rows: bars.length,
        sha256: sha256(csv), from_ms: bars[0].time, to_ms: bars[bars.length - 1].time}}}));
    return manifest;
}

/** Write hourly funding rows ({time_ms, interest_1h}: the END of the hour) as funding.csv. Returns the path. */
function writeFunding(folder, rows) {
    const lines = [FUNDING_HEADER].concat(rows.map(
        r => `${r.time_ms},${8 * r.interest_1h},${r.interest_1h},20000,20000`));
    const file = path.join(folder, 'funding.csv');
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
}

// ---------------------------------------------------------------------------------------------------------------
// Changing the future. Every function returns new data; the input is never changed. A bar "at or after T" is a bar
// whose open time is T or later. A funding row is "at or after T" when its HOUR begins at T or later (time_ms is the
// end of the hour): a row is known only when its hour ends, so a run may read the row that ends at T before T, and
// the broker charges the hour in progress at T at that hour's rate (docs/backtest.md, "Funding history"). Changing
// only the hours that begin at or after T leaves both of those alone.

const hourBegins = (row) => row.time_ms - HOUR;

/** The kinds of change. `truncate` removes the data at and after T; the others change it. */
const KINDS = Object.freeze(['shift', 'reflect', 'nudge', 'truncate']);

/** Trades closed strictly before the cut. End-of-run marks do not close trades. */
const closedTradesBefore = (trades, cut) => trades.filter(t => !t.open_at_end && t.exit_ms < cut);

/**
 * Change every bar at or after `from`. `shift`: every price x 1.4 (a large gap up at T, on the tick grid). `reflect`:
 * every price mirrored around the close before T (every move the other way, high and low swapped). `nudge`: the
 * bar moves one tick up or down by the parity of its minute, and the volume changes by one (the smallest change that
 * is still a change). `truncate`: the bars are gone.
 * @param {Array<Object>} bars  oldest first
 * @param {number} from  epoch ms
 * @param {string} kind  one of KINDS
 */
function changeBars(bars, from, kind) {
    if (kind === 'truncate') {
        return bars.filter(b => b.time < from);
    }
    const before = bars.filter(b => b.time < from);
    const pivot = before.length ? before[before.length - 1].close : bars[0].open;
    return bars.map((b) => {
        if (b.time < from) {
            return b;
        }
        if (kind === 'shift') {
            return {time: b.time, open: half(b.open * 1.4), high: half(b.high * 1.4), low: half(b.low * 1.4),
                close: half(b.close * 1.4), volume: b.volume + 1};
        }
        if (kind === 'reflect') {
            const mirror = (p) => Math.max(1, half(2 * pivot - p));
            return {time: b.time, open: mirror(b.open), high: mirror(b.low), low: mirror(b.high),
                close: mirror(b.close), volume: b.volume + 1};
        }
        if (kind === 'nudge') {
            const d = (Math.floor(b.time / MINUTE) % 2 === 0 ? 1 : -1) * 0.5;
            return {time: b.time, open: b.open + d, high: b.high + d, low: b.low + d, close: b.close + d,
                volume: b.volume + 1};
        }
        throw new Error(`Unknown change ${kind}`);
    });
}

/**
 * Change the funding rows whose hour begins at or after `from`. `shift`: the rate becomes -3 x the rate + 0.00005 a
 * row (a large change of the carry signal and of what is charged). `reflect`: the rate is mirrored around the mean of
 * the rows before (a different regime). `nudge`: +0.00000001 on the hour (small, but a change). `truncate`: gone.
 */
function changeFunding(rows, from, kind) {
    if (kind === 'truncate') {
        return rows.filter(r => hourBegins(r) < from);
    }
    const before = rows.filter(r => hourBegins(r) < from);
    const centre = before.length ? before.reduce((a, r) => a + r.interest_1h, 0) / before.length : 0;
    return rows.map((r) => {
        if (hourBegins(r) < from) {
            return r;
        }
        const rate = {shift: -3 * r.interest_1h + 0.00005, reflect: 2 * centre - r.interest_1h,
            nudge: r.interest_1h + 0.00000001}[kind];
        if (rate === undefined) {
            throw new Error(`Unknown change ${kind}`);
        }
        return {time_ms: r.time_ms, interest_1h: rate};
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Running

/**
 * One scenario: what to replay and with which settings.
 * @typedef {Object} Scenario
 * @property {string} name
 * @property {string} strategy   'zones', 'tsmom' or 'carry' (the run command's STRATEGIES)
 * @property {Array<Object>} bars  1-minute bars, warm-up included
 * @property {Array<Object>|null} funding  hourly rows {time_ms, interest_1h}, or null for no fundingHistory
 * @property {number} from  replay start, epoch ms
 * @property {number} to    replay end (exclusive), epoch ms
 * @property {Object} [config]  extra run-config keys (timeframes, strategy parameters, broker)
 */

/**
 * Run a scenario through the run command on the given data, then build the trade log and the daily equity points
 * the way the report does. `to` is the replay end of this run (a truncated run ends at its cut).
 * @param {Workspace} ws
 * @param {Scenario} scenario
 * @param {{bars: Array, funding: (Array|null), to: number, label: string}} input
 * @returns {Promise<Object>} {label, to, ledger, requests, decisions, trades, equity, ledgerSha256, barsReplayed}
 */
async function run(ws, scenario, {bars, funding, to, label}) {
    const folder = ws.folder('data');
    const config = Object.assign({instrument: 'BTC-PERPETUAL', data: {manifest: writeStore(folder, bars)},
        from: new Date(scenario.from).toISOString(), to: new Date(to).toISOString()}, scenario.config || {});
    if (scenario.strategy !== 'zones') {
        config.strategy = scenario.strategy;
    }
    if (funding) {
        config.fundingHistory = writeFunding(folder, funding);
    }
    const normalised = normaliseConfig(config);
    const trial = {family: 'lookahead', purpose: 'unit test', writer: 'w', trialsDir: ws.folder('trials'),
        git: CLEAN_GIT};
    // report: false because the report is generated below with a short bootstrap: nothing here reads the metrics
    const {dir, result} = await runFromConfig(normalised, {out: ws.folder('runs'), runId: 'run', trial,
        report: false});
    const report = generateReport(dir, {seed: 1, bootstrapReps: 10});
    const venue = HistoricalDataConnector.VENUES[normalised.venue];
    const window = {from_ms: Date.parse(normalised.from), to_ms: Date.parse(normalised.to)};
    const history = HistoricalDataConnector.loadHistory({manifestPath: normalised.data.manifest, from: window.from_ms,
        to: window.to_ms, holdout: {purpose: 'research'}});
    const equity = equityPoints({ledger: result.ledger, bars: history, spec: resolveSpec(normalised), window,
        dayOffsetMs: (venue.barOffsetsMinutes[1440] || 0) * MINUTE});
    return {label, to, ledger: result.ledger, requests: result.requests, decisions: result.decisions,
        trades: report.trades, equity, ledgerSha256: result.ledgerHash, barsReplayed: result.barsReplayed};
}

/** The run on the scenario's own data, from the scenario's replay start to its end. */
function runOriginal(ws, scenario) {
    return run(ws, scenario, {bars: scenario.bars, funding: scenario.funding, to: scenario.to, label: 'original'});
}

/**
 * The run on data changed from `cut` on: bars and funding together, so the comparison covers both. With `kind`
 * `truncate` the data and the replay end at `cut`. Any other run ends `tail` ms after the cut (the data after
 * that is not in the file), to keep the test fast: a leak that reads far ahead still sees data that changed, or none.
 * @param {Workspace} ws
 * @param {Scenario} scenario
 * @param {number} cut  T, epoch ms
 * @param {string} kind  one of KINDS
 * @param {{tail?: number, what?: string}} [options]  `what`: 'both' (default), 'bars' or 'funding' says what changes
 */
function runChanged(ws, scenario, cut, kind, {tail = 6 * HOUR, what = 'both'} = {}) {
    const end = kind === 'truncate' ? cut : Math.min(scenario.to, cut + tail);
    const changeBarsToo = what !== 'funding';
    const changeFundingToo = what !== 'bars';
    const barsIn = scenario.bars.filter(b => b.time < end);
    const bars = changeBarsToo ? changeBars(barsIn, cut, kind) : barsIn;
    // A truncated funding file keeps the hours that begin before T; one that is not truncated keeps those that
    // begin before the end of the replay (the loader drops the rest)
    const fundingIn = scenario.funding && scenario.funding.filter(r => hourBegins(r) < end);
    const funding = fundingIn && (changeFundingToo ? changeFunding(fundingIn, cut, kind) : fundingIn);
    return run(ws, scenario, {bars, funding, to: end, label: `${what === 'both' ? '' : `${what} only, `}${kind} at ` +
        `${new Date(cut).toISOString()}`});
}

// ---------------------------------------------------------------------------------------------------------------
// Comparing

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms));
const brief = (x) => JSON.stringify(x, (k, v) => (
    typeof v === 'number' && Number.isFinite(v) ? Number(v.toPrecision(10)) : v));

/**
 * The first record of a list that is not what the reference has, or that the reference cannot have: `ref` holds
 * everything made before the cut, so `other` must start with exactly `ref`, and whatever follows must be dated at
 * or after the cut (a record dated before the cut that the truncated run lacks was made with later information).
 * @returns {{time: number, text: string}|null}
 */
function firstRecordDifference(kind, ref, other, cut) {
    for (let i = 0; i < ref.length; i++) {
        if (i >= other.length) {
            return {time: ref[i].time, text: `${kind} #${i} (${iso(ref[i].time)}) is missing from the run: ` +
                `${brief(ref[i])}`};
        }
        if (!same(ref[i], other[i])) {
            const time = Math.min(ref[i].time === undefined ? Infinity : ref[i].time,
                other[i].time === undefined ? Infinity : other[i].time);
            return {time, text: `${kind} #${i} dated ${iso(other[i].time)} differs.\n  before-T reference: ` +
                `${brief(ref[i])}\n  this run:           ${brief(other[i])}`};
        }
    }
    for (let i = ref.length; i < other.length; i++) {
        if (other[i].time !== null && other[i].time !== undefined && other[i].time < cut) {
            return {time: other[i].time, text: `${kind} #${i} is dated ${iso(other[i].time)}, before the cut, ` +
                `but the run that never saw the data from the cut on did not make it: ${brief(other[i])}`};
        }
    }
    return null;
}

/** The first difference between two lists of rows matched by position (trades, equity points). */
function firstRowDifference(kind, ref, other, timeOf) {
    for (let i = 0; i < Math.max(ref.length, other.length); i++) {
        if (!same(ref[i], other[i])) {
            const row = ref[i] || other[i];
            return {time: timeOf(row), text: `${kind} #${i} (${iso(timeOf(row))}) differs.\n  before-T reference: ` +
                `${brief(ref[i])}\n  this run:           ${brief(other[i])}`};
        }
    }
    return null;
}

/**
 * Compare a run with the truncated run at `cut`. Returns null when everything the run emitted before the cut is
 * identical to what the truncated run emitted, or a message naming the earliest differing record and its time.
 *
 * What is compared, and what "before T" means for each (docs/eval-code.md):
 * - ledger rows (fills, fees, funding charges, deposits): dated by the bar they happened in, so rows dated before T;
 * - order requests and decisions: dated by the clock when made. The truncated run holds all of them that could be
 *   made without bar T, so the run must start with exactly those, in order;
 * - trades the report builds: the ones that had closed before T (an open trade is marked at the end of the run, which
 *   differs by construction), with every figure, MAE and MFE included;
 * - daily equity points dated at or before T: realised equity from the ledger and the mark from the last bar that had
 *   closed. A point dated after T is built from data after T.
 * @param {Object} reference  the truncated run
 * @param {Object} other
 * @param {number} cut
 * @returns {string|null}
 */
function firstDifference(reference, other, cut) {
    const found = [];
    const refLedger = reference.ledger;
    const otherLedger = other.ledger;
    const nullTimed = (e) => e.time === null || e.time === undefined;
    // Rows dated before the cut, plus deposits that carry no time; the ledger of the truncated run is all of them
    const early = otherLedger.filter(e => nullTimed(e) || e.time < cut);
    found.push(firstRecordDifference('ledger row', refLedger, early, cut));
    found.push(firstRecordDifference('order request', reference.requests, other.requests, cut));
    found.push(firstRecordDifference('decision', reference.decisions, other.decisions, cut));
    const closedBefore = (run) => closedTradesBefore(run.trades, cut);
    found.push(firstRowDifference('trade-log row', closedBefore(reference), closedBefore(other), t => t.exit_ms));
    const refTimes = new Map(reference.equity.map(p => [p.time, p]));
    const points = other.equity.filter(p => p.time <= cut);
    found.push(firstRowDifference('equity point', points.map(p => refTimes.get(p.time)), points, p => p.time));
    const real = found.filter(Boolean).sort((a, b) => a.time - b.time);
    if (!real.length) {
        return null;
    }
    const refHash = hashJson(refLedger).slice(0, 12);
    const early12 = hashJson(early).slice(0, 12);
    return `${other.label}: the first difference before ${iso(cut)} is at ${iso(real[0].time)}.\n${real[0].text}\n` +
        `(${real.length} kind(s) of record differ; ledger sha256 before T: reference ${refHash}, this run ${early12})`;
}

/** What a run did before the cut: how many order requests, fills and decisions, and whether it held a position at T. */
function activityBefore(run, cut) {
    const before = (list) => list.filter(e => e.time !== null && e.time < cut);
    const fills = before(run.ledger).filter(e => e.type === 'fill');
    const last = fills[fills.length - 1];
    const heldAtCut = !!last && Math.abs(last.position) > 1e-9;
    return {placeOrders: run.requests.filter(r => r.time < cut && r.method === 'placeOrder').length,
        requests: before(run.requests).length, fills: fills.length, decisions: before(run.decisions).length,
        heldAtCut};
}

module.exports = {MINUTE, HOUR, DAY, KINDS, Workspace, writeStore, writeFunding, changeBars, changeFunding, run,
    runOriginal, runChanged, firstDifference, activityBefore, hourBegins, closedTradesBefore};
