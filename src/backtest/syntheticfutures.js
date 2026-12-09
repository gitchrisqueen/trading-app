/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * A deterministic, seeded synthetic CME futures set (cme-futures-1) for ES, NQ and GC (issue #570). It exists so the
 * six-cell futures score and the holdout command can be timed on data that trades: the walk-forwards of
 * backtests/futures-sd/ are flat on any set that has no edge, and a flat fold writes no test run, so the doubled-cost
 * command and the score have nothing to read.
 *
 * Synthetic only. Nothing here is derived from real market data: the price path is a seeded random walk (a volatility
 * regime that moves by day, heavier volume and range in the regular session, a wide first half hour), and the bars
 * are written with the repo's own writer (`futuresdata.writeDataset`), so a run reads them as it reads a real fetch.
 * The set has no edge: every candidate loses on it. It trades because the walk makes supply/demand zones that the
 * `ota` rules enter, not because it pays. To time a run, relax the selection thresholds of a copy of the config so
 * the folds select and trade (docs/futures-run.md, "Timing the score and the holdout on a synthetic set").
 *
 * Contract specs (public): ES and NQ tick 0.25 index points at $50 and $20 a point; GC tick 0.10 dollars a troy
 * ounce at 100 ounces. Quarterly H M U Z months, last trading day the third Friday at 08:30 CT, for ES and NQ; GC
 * lists every month, holds the G J M Q Z cycle, and its last trading day is the third-last business day of the month.
 * Sources: https://www.cmegroup.com/markets/equities/sp/e-mini-sandp500.contractSpecs.html,
 * https://www.cmegroup.com/markets/equities/nasdaq/e-mini-nasdaq-100.contractSpecs.html and
 * https://www.cmegroup.com/markets/metals/precious/gold.contractSpecs.html. The session calendar is the repo's own
 * (cmecalendar.js, cmesessions.js), the one of the existing synthetic fixtures. The start prices and annual
 * volatilities below are round numbers chosen for the test, not market values.
 *
 * Backtest only: no order is placed and nothing talks to an exchange.
 */
'use strict';

const {writeDataset} = require('./futuresdata');
const {expectedDayTable} = require('./cmecalendar');
const {tradeDate, sessionBounds} = require('./cmesessions');

const MIN = 60000;
const DAY = 86400000;
/** The pre-registered layout: warm-up from 2018-12-01 and the end of the futures holdout (to exclusive). */
const DEFAULT_START = Date.UTC(2018, 11, 1);
const DEFAULT_END = Date.UTC(2026, 11, 7);
const DEFAULT_SEED = 20261208;
const DEFAULT_LIST_DAYS = 274;
const DEFAULT_ROLL_DAYS = 10;
const CARRY = 0.006;

const SPECS = Object.freeze({
    ES: {price: 2700, vol: 0.15, tick: 0.25, dec: 2, pv: '50', unit: 'IPNT', idBase: 40000},
    NQ: {price: 6500, vol: 0.22, tick: 0.25, dec: 2, pv: '20', unit: 'IPNT', idBase: 42000},
    GC: {price: 1220, vol: 0.13, tick: 0.1, dec: 1, pv: '100', unit: 'TRYOZ', idBase: 44000},
});
const CODES_Q = {2: 'H', 5: 'M', 8: 'U', 11: 'Z'};
const CODES_GC = {0: 'F', 1: 'G', 2: 'H', 3: 'J', 4: 'K', 5: 'M', 6: 'N', 7: 'Q', 8: 'U', 9: 'V', 10: 'X', 11: 'Z'};
const GC_CYCLE = new Set([1, 3, 5, 7, 11]);

/** mulberry32: a small seeded generator, uniform on [0, 1). */
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const logistic = (x) => 1 / (1 + Math.exp(-x));

function thirdFriday(y, m) {
    const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
    return 1 + ((5 - first + 7) % 7) + 14;
}

/** The closed trade dates and the short-session closes (12:00 CT) of the calendar table for the years of the range. */
function calendarOf(root, startMs, endMs) {
    const table = expectedDayTable(new Date(startMs).getUTCFullYear(), new Date(endMs).getUTCFullYear(), root);
    const closed = new Set();
    const shortClose = new Map();
    for (const e of table) {
        if (e.kind === 'holiday') {
            if (e.open && e.open.includes(root)) shortClose.set(e.date, 12 * 60);
            else closed.add(e.date);
        } else shortClose.set(e.date, 12 * 60);
    }
    return {closed, shortClose};
}

/** Every contract that is listed inside the range, with its expiry, listing window and id. */
function contractsOf(root, spec, cal, {startMs, endMs, listDays}) {
    const businessDay = (ms) => {
        const dow = new Date(ms).getUTCDay();
        return dow !== 0 && dow !== 6 && !cal.closed.has(new Date(ms).toISOString().slice(0, 10));
    };
    const expiryMs = (y, m) => {
        if (root === 'GC') {
            let ms = Date.UTC(y, m + 1, 0);
            let count = 0;
            for (;; ms -= DAY) {
                if (businessDay(ms) && ++count === 3) break;
            }
            const d = new Date(ms);
            const cdt = (m > 2 && m < 10) || (m === 2 && d.getUTCDate() > 14) || (m === 10 && d.getUTCDate() < 4);
            return Date.UTC(y, m, d.getUTCDate(), cdt ? 17 : 18, 30);
        }
        return Date.UTC(y, m, thirdFriday(y, m), m !== 11 ? 13 : 14, 30);
    };
    // GC first notice: the last business day of the month before the contract month
    const fndMs = (y, m) => {
        let ms = Date.UTC(y, m, 0);
        while (!businessDay(ms)) ms -= DAY;
        return ms;
    };
    const months = root === 'GC' ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] : [2, 5, 8, 11];
    const contracts = [];
    const lastYear = new Date(endMs).getUTCFullYear() + 1;
    for (let y = new Date(startMs).getUTCFullYear(); y <= lastYear; y++) {
        for (const m of months) {
            const e = expiryMs(y, m);
            if (e <= startMs) continue;
            const cycle = root !== 'GC' || GC_CYCLE.has(m);
            const days = cycle ? listDays : 60;
            if (e - days * DAY >= endMs) continue;
            const code = root === 'GC' ? CODES_GC[m] : CODES_Q[m];
            contracts.push({symbol: `${root}${code}${y}`, raw: `${root}${code}${y % 10}`, expiry: e, cycle,
                listDays: days, fnd: root === 'GC' ? fndMs(y, m) : e, id: String(spec.idBase + contracts.length)});
        }
    }
    const cycleList = contracts.filter((k) => k.cycle);
    cycleList.forEach((k, i) => {
        k.prevAnchor = i > 0 ? cycleList[i - 1].fnd : k.fnd - 90 * DAY;
    });
    return contracts;
}

/** The session minutes (UTC epoch ms) of the calendar between the start and the end. */
function sessionMinutes(cal, startMs, endMs) {
    const times = [];
    for (let ms = startMs; ms < endMs; ms += MIN) {
        const d = tradeDate(ms);
        if (d === null || cal.closed.has(d)) continue;
        const sc = cal.shortClose.get(d);
        if (sc !== undefined && ms >= sessionBounds(d, sc).closeMs) continue;
        times.push(ms);
    }
    return times;
}

/**
 * The 1-minute path of the underlying: open, high, low, close and a base volume per session minute. A daily volatility
 * regime (an AR(1) in log volatility), a range shape by Central time (the first half hour of the regular session
 * wide, the rest of it moderate, overnight quiet), prices on the tick grid.
 */
function underlyingPath(times, spec, rand, volMultiplier) {
    const gauss = () => {
        let u = 0;
        while (u === 0) u = rand();
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
    };
    const q = (x) => Math.round(x / spec.tick) * spec.tick;
    const n = times.length;
    const O = new Float64Array(n);
    const H = new Float64Array(n);
    const L = new Float64Array(n);
    const C = new Float64Array(n);
    const VB = new Float64Array(n);
    const perMin = spec.vol * volMultiplier / Math.sqrt(252 * 1380);
    let price = spec.price;
    let logVol = 0;
    let lastDay = '';
    for (let i = 0; i < n; i++) {
        const d = new Date(times[i] - 6 * 3600000);
        const day = d.toISOString().slice(0, 10);
        if (day !== lastDay) {
            lastDay = day;
            logVol = 0.97 * logVol + 0.18 * gauss();
        }
        const cm = d.getUTCHours() * 60 + d.getUTCMinutes();
        const rth = cm >= 510 && cm < 900;
        const open = cm >= 510 && cm < 540;
        const sdl = perMin * Math.exp(logVol) * (open ? 3 : rth ? 1.4 : 0.55);
        const o = price;
        const c = Math.max(spec.price * 0.2, q(o * Math.exp(sdl * gauss())));
        const wig = Math.abs(o * sdl * gauss()) * 0.5;
        O[i] = o;
        C[i] = c;
        H[i] = q(Math.max(o, c) + wig);
        L[i] = q(Math.min(o, c) - wig);
        VB[i] = (open ? 4500 : rth ? 1800 : 260) * (0.5 + rand());
        price = c;
    }
    return {O, H, L, C, VB};
}

/** The share of the base volume a contract holds at time t: the front of the roll window gets nearly all of it. */
function weightOf(root, k, t, rollDays) {
    if (root === 'GC') {
        if (!k.cycle) return 0.02;
        const up = logistic((t - (k.prevAnchor - rollDays * DAY)) / (2 * DAY));
        const down = logistic(((k.fnd - rollDays * DAY) - t) / (1.5 * DAY));
        return 0.01 + 0.99 * up * down;
    }
    const upq = logistic((t - (k.expiry - 98 * DAY)) / (3 * DAY));
    const downq = logistic(((k.expiry - 8 * DAY) - t) / (1.5 * DAY));
    return 0.02 + 0.98 * upq * downq;
}

/**
 * Build the set in memory.
 * @param {Object} options
 * @param {string} [options.root]  ES, NQ or GC (default ES)
 * @param {number} [options.start]  first session minute, epoch ms (default 2018-12-01 00:00 UTC)
 * @param {number} [options.end]  end, exclusive (default 2026-12-07 00:00 UTC, the end of the futures holdout)
 * @param {number} [options.seed]  the seed of the path and the volumes (default 20261208)
 * @param {number} [options.volMultiplier]  scales the annual volatility (default 1)
 * @param {number} [options.listDays]  days a contract of the held cycle is listed before its expiry (default 274)
 * @param {number} [options.rollDays]  GC: days before first notice the volume leader moves on (default 10)
 * @returns {{defs: Map, bars: Map, root: string, sessionMinutes: number, contracts: number, barRows: number}}
 */
function buildSyntheticSet(options = {}) {
    const root = options.root || 'ES';
    const spec = SPECS[root];
    if (!spec) throw new Error(`Unknown root ${root}: ES, NQ or GC`);
    const startMs = options.start === undefined ? DEFAULT_START : options.start;
    const endMs = options.end === undefined ? DEFAULT_END : options.end;
    if (!(Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < endMs)) {
        throw new Error('start and end must be epoch ms with start before end');
    }
    const listDays = options.listDays === undefined ? DEFAULT_LIST_DAYS : options.listDays;
    const rollDays = options.rollDays === undefined ? DEFAULT_ROLL_DAYS : options.rollDays;
    const rand = rng(options.seed === undefined ? DEFAULT_SEED : options.seed);
    const fmt = (x) => x.toFixed(spec.dec);
    const q = (x) => Math.round(x / spec.tick) * spec.tick;

    const cal = calendarOf(root, startMs, endMs);
    const contracts = contractsOf(root, spec, cal, {startMs, endMs, listDays});
    const times = sessionMinutes(cal, startMs, endMs);
    const {O, H, L, C, VB} = underlyingPath(times, spec, rand, options.volMultiplier || 1);

    const lowerBound = (t) => {
        let lo = 0;
        let hi = times.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (times[mid] < t) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    };
    const defs = new Map();
    const bars = new Map();
    let barRows = 0;
    for (const k of contracts) {
        const from = lowerBound(Math.max(startMs, k.expiry - k.listDays * DAY));
        const to = lowerBound(Math.min(k.expiry, endMs));
        if (to <= from) continue;
        const rows = new Array(to - from);
        for (let i = from, j = 0; i < to; i++, j++) {
            const t = times[i];
            const basis = q(C[i] * CARRY * ((k.expiry - t) / (365 * DAY)));
            const v = Math.max(1, Math.round(VB[i] * weightOf(root, k, t, rollDays)));
            // join, not a template: a template keeps a tree of small pieces per row, ten times the memory of a flat row
            rows[j] = [t, fmt(O[i] + basis), fmt(H[i] + basis), fmt(L[i] + basis), fmt(C[i] + basis), v].join(',');
        }
        defs.set(k.id, {symbol: k.symbol, rawSymbol: k.raw, instrumentId: k.id, root, expirationMs: k.expiry,
            tickSize: String(spec.tick), pointValue: spec.pv, unitOfMeasure: spec.unit, currency: 'USD'});
        bars.set(k.symbol, {rows, fromMs: times[from], toMs: times[to - 1]});
        barRows += rows.length;
    }
    return {defs, bars, root, sessionMinutes: times.length, contracts: bars.size, barRows};
}

/**
 * Build the set and write it under `outDir` with the repo's own dataset writer (definitions.csv, one bar file per
 * contract, settlements.csv with no rows, manifest.json). `outDir` must not exist or be empty. `options.roots` (an
 * array of roots, such as ['ES', 'NQ', 'GC']) writes several roots into the one dataset, as the pre-registered
 * `data/cme` holds them: root i uses the seed plus i, so the roots do not share one path, and the first root's path is
 * the one `root` alone gives.
 * @returns {{outDir: string, root: string, sessionMinutes: number, contracts: number, barRows: number}}
 */
function writeSyntheticSet(outDir, options = {}) {
    const roots = options.roots || [options.root || 'ES'];
    const seed = options.seed === undefined ? DEFAULT_SEED : options.seed;
    const defs = new Map();
    const bars = new Map();
    const total = {sessionMinutes: 0, contracts: 0, barRows: 0};
    roots.forEach((root, i) => {
        const set = buildSyntheticSet(Object.assign({}, options, {root, seed: seed + i}));
        for (const [id, def] of set.defs) defs.set(id, def);
        for (const [symbol, b] of set.bars) bars.set(symbol, b);
        total.sessionMinutes += set.sessionMinutes;
        total.contracts += set.contracts;
        total.barRows += set.barRows;
    });
    writeDataset({outDir, defs, bars, settlements: [], source: 'synthetic seeded random walk (timing rehearsal only)'});
    return Object.assign({outDir, root: roots.join(',')}, total);
}

module.exports = {buildSyntheticSet, writeSyntheticSet, SPECS, DEFAULT_START, DEFAULT_END, DEFAULT_SEED};
