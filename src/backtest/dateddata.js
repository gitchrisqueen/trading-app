/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Deribit dated BTC futures history: which contracts and which time windows a research range needs, and the
 * continuous adjusted series built from them. The Deribit-specific half of the work; the adjustment itself is the
 * instrument-agnostic backadjust.js. No network here: the fetcher (scripts/data/fetch-deribit-history.js --dated)
 * writes the files, this module reads them. See docs/dated-futures.md.
 */
'use strict';

const path = require('path');
const {loadBars} = require('./barstore');
const {backAdjust} = require('./backadjust');
const holdout = require('./holdout');
const {ROLL_DAYS, heldContract, rollSchedule} = require('./datedfutures');

const DAY_MS = 24 * 3600 * 1000;
/** Time read around a roll, on both sides: the new contract before it (reference minute) and the old one after it. */
const ROLL_MARGIN_MS = DAY_MS;

/** A series may end this much before `to` (a month file's last minute, a quiet end of range) and still be whole. */
const SHORT_TOLERANCE_MS = DAY_MS;

class DatedDataError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'DatedDataError';
        this.code = code;
    }
}

function finiteMs(value, label) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be epoch milliseconds`);
    return value;
}

/**
 * The contracts and the roll list for the research range [fromMs, toMs), by the roll rule of datedfutures.js.
 * A roll exactly at `fromMs` is already behind: the series starts on the contract it rolled into.
 * Each contract's window covers what the series reads of it: its held stretch, plus one day before its roll in
 * (the reference minute) and one day after its roll out (to see that its data goes on).
 * @returns {{initial: string, rolls: Array<{atMs: number, from: string, to: string}>,
 *   contracts: Array<{name: string, from: number, to: number}>}}
 */
function datedPlan(fromMs, toMs, {rollDays = ROLL_DAYS} = {}) {
    finiteMs(fromMs, 'fromMs');
    finiteMs(toMs, 'toMs');
    if (toMs <= fromMs) throw new Error('toMs must be after fromMs');
    const initial = heldContract(fromMs, rollDays);
    const rolls = rollSchedule(fromMs + 1, toMs - 1, rollDays).map((r) => ({atMs: r.timeMs, from: r.from, to: r.to}));
    const contracts = [initial, ...rolls.map((r) => r.to)].map((name, k) => ({
        name,
        from: k === 0 ? fromMs : Math.max(fromMs, rolls[k - 1].atMs - ROLL_MARGIN_MS),
        to: k < rolls.length ? Math.min(toMs, rolls[k].atMs + ROLL_MARGIN_MS) : toMs,
    }));
    return {initial, rolls, contracts};
}

/** Where the fetcher puts a contract's 1-minute manifest under `root` (default `data/deribit`). */
function contractManifestPath(root, name) {
    return path.join(root, name, '1', 'manifest.json');
}

/**
 * Load the dated contracts of [from, to) and build the continuous adjusted series. The whole range read goes
 * through the holdout guard as a research read first, so a range that touches the locked holdout throws before any
 * file is opened. Needs the files the fetcher wrote for every contract of `datedPlan(from, to)`.
 * @param {Object} p
 * @param {string} p.root  folder holding `<contract>/1/manifest.json` (default `data/deribit`)
 * @param {number} p.from  epoch ms, inclusive
 * @param {number} p.to    epoch ms, exclusive
 * @param {string} [p.evalDir]  holdout config folder (tests only)
 * @param {Function} [p.loadBarsImpl]  tests only
 * @returns {Object} backAdjust's result plus `plan`
 * @throws {DatedDataError} SHORT_SERIES when the data ends before a roll or more than a day before `to`
 */
function loadDatedSeries({root = path.join('data', 'deribit'), from, to, evalDir, rollDays = ROLL_DAYS,
    maxLookbackBars, loadBarsImpl = loadBars}) {
    const plan = datedPlan(from, to, {rollDays});
    const readFrom = Math.min(...plan.contracts.map((c) => c.from));
    const readTo = Math.max(...plan.contracts.map((c) => c.to));
    holdout.assertRangeAllowed({from: readFrom, to: readTo, purpose: 'research'}, {evalDir});
    const bars = {};
    for (const c of plan.contracts) {
        bars[c.name] = loadBarsImpl({manifestPath: contractManifestPath(root, c.name), from: c.from, to: c.to});
    }
    const series = backAdjust({bars, rolls: plan.rolls, initial: plan.initial, fromMs: from, toMs: to,
        maxLookbackBars});
    const refetch = `re-run: npm run fetch:deribit -- --dated --from ${new Date(from).toISOString()} ` +
        `--to ${new Date(to).toISOString()}`;
    if (series.stoppedBefore) {
        throw new DatedDataError('SHORT_SERIES', `${series.stoppedBefore.from} has no data up to its roll at ` +
            `${new Date(series.stoppedBefore.atMs).toISOString()}; ${refetch}`);
    }
    const last = series.length ? series.time[series.length - 1] : -Infinity;
    if (last < to - SHORT_TOLERANCE_MS) {
        const at = series.length ? new Date(last).toISOString() : 'no bar';
        throw new DatedDataError('SHORT_SERIES', `the series ends at ${at}, before ${new Date(to).toISOString()}; ` +
            refetch);
    }
    return Object.assign(series, {plan});
}

module.exports = {datedPlan, contractManifestPath, loadDatedSeries, DatedDataError, ROLL_MARGIN_MS,
    SHORT_TOLERANCE_MS};
