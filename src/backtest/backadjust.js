/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * A continuous, causal, difference-adjusted series built from the bars of several dated futures contracts and a
 * roll schedule. Instrument-agnostic: it knows contract names only as keys, never a venue, a calendar or a tick.
 * Deribit's rules live in dateddata.js; a CME caller (ES, NQ, GC) passes its own bars and schedule. See
 * docs/dated-futures.md ("The continuous series").
 *
 * Input
 *   bars   {[contract]: store}  one store per contract, in the shape of barstore.loadBars: `length` and the
 *                               columns `time`, `open`, `high`, `low`, `close`, `volume` (time strictly increasing)
 *   rolls  [{atMs, from, to}]   ascending in `atMs`; each `from` is the contract held before it (the first `from`
 *                               is the starting contract) and equals the previous roll's `to`. A roll may carry
 *                               `gap` (a finite number the caller computed from data known before `atMs`, such as
 *                               a CME settlement spread): it then replaces the minute gap below, and the applied
 *                               roll also records `minuteGap` and `gapSource: 'given'`. Without it nothing changes.
 *
 * Rule (forward, as-of adjustment)
 *   - Bars with time < rolls[0].atMs come from the starting contract, bars in [rolls[i].atMs, rolls[i+1].atMs) from
 *     rolls[i].to. A bar is taken whole from the contract held at its open time.
 *   - At a roll at time T the gap is  oldClose - newClose  on the LAST MINUTE BEFORE T that both contracts have a bar
 *     (the bar opened at or before T - 1 minute; its close is known at T). From T on, every bar of the new contract
 *     is shifted by the running total of gaps: adjusted = raw + offset. At the join the adjusted series is
 *     continuous (the last old bar and the first new bar differ only by the new contract's own move).
 *   - The offset of a bar depends only on the rolls at or before it, and each roll's gap only on bars strictly
 *     before the roll. A stored adjusted bar never changes when later data arrives, so a decision taken at time t
 *     from adjusted bars up to t is the decision a live system would take.
 *   - The series is anchored at the STARTING contract's price level, not at today's: its level drifts from any real
 *     contract's by the sum of the gaps (basis). Differences, ranges and zones are exact; ratios and percentages are
 *     only approximate, and a level can in principle fall to zero or below (`minAdjustedLow` reports the lowest).
 *   - Fills use the held contract's own prices: `rawOpen`, `rawHigh`, `rawLow`, `rawClose` and `contract` per bar.
 */
'use strict';

const MINUTE_MS = 60000;
/** How far back from a roll the reference bar may be (in minutes) before the roll is refused. */
const MAX_LOOKBACK_BARS = 60;

class BackAdjustError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'BackAdjustError';
        this.code = code;
    }
}

const COLUMNS = ['time', 'open', 'high', 'low', 'close', 'volume'];

function checkStore(name, store) {
    if (!store || !Number.isInteger(store.length) || store.length < 0) {
        throw new BackAdjustError('BAD_BARS', `bars for ${name} must be a store with a length`);
    }
    for (const col of COLUMNS) {
        if (!store[col] || store[col].length < store.length) {
            throw new BackAdjustError('BAD_BARS', `bars for ${name} have no "${col}" column`);
        }
    }
    for (let i = 0; i < store.length; i++) {
        if (!COLUMNS.every((col) => Number.isFinite(store[col][i]))) {
            throw new BackAdjustError('BAD_BARS', `bars for ${name}, row ${i}: every column must be finite`);
        }
        if (i > 0 && store.time[i] <= store.time[i - 1]) {
            throw new BackAdjustError('BAD_BARS', `bars for ${name}, row ${i}: time is not strictly increasing`);
        }
    }
}

function checkRolls(rolls, initial) {
    if (!Array.isArray(rolls)) throw new BackAdjustError('BAD_ROLLS', 'rolls must be an array');
    let held = initial;
    let previous = -Infinity;
    rolls.forEach((roll, i) => {
        if (!roll || !Number.isFinite(roll.atMs) || typeof roll.from !== 'string' || typeof roll.to !== 'string') {
            throw new BackAdjustError('BAD_ROLLS', `roll ${i} must be {atMs, from, to}`);
        }
        if (roll.atMs <= previous) {
            throw new BackAdjustError('BAD_ROLLS', `roll ${i}: atMs must be strictly after the previous roll`);
        }
        if (roll.from !== held || roll.to === roll.from) {
            throw new BackAdjustError('BAD_ROLLS', `roll ${i} rolls out of ${roll.from} but ${held} is held`);
        }
        if (roll.gap !== undefined && !Number.isFinite(roll.gap)) {
            throw new BackAdjustError('BAD_ROLLS', `roll ${i}: a given gap must be a finite number`);
        }
        previous = roll.atMs;
        held = roll.to;
    });
}

/** First index in `store` with time >= t. */
function lowerBound(store, t) {
    let lo = 0;
    let hi = store.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (store.time[mid] < t) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/**
 * The latest minute before `atMs` (within `maxLookbackBars` minutes) that both contracts have a bar, as the two bar
 * indexes. Walks back from the last bar of each store before `atMs`; uses no bar at or after `atMs`.
 */
function referenceBars(oldStore, newStore, atMs, maxLookbackBars) {
    let i = lowerBound(oldStore, atMs) - 1;
    let j = lowerBound(newStore, atMs) - 1;
    const earliest = atMs - maxLookbackBars * MINUTE_MS;
    while (i >= 0 && j >= 0) {
        const a = oldStore.time[i];
        const b = newStore.time[j];
        if (a < earliest || b < earliest) return null;
        if (a === b) return {i, j};
        if (a > b) i--;
        else j--;
    }
    return null;
}

/**
 * @param {Object} p
 * @param {Object<string, Object>} p.bars  per-contract stores (see the header)
 * @param {Array<{atMs: number, from: string, to: string}>} p.rolls
 * @param {string} [p.initial]  contract held first; default `rolls[0].from`. Required when there are no rolls
 * @param {number} [p.fromMs]   first bar time kept (inclusive); default: all
 * @param {number} [p.toMs]     bar time limit (exclusive); default: all
 * @param {number} [p.maxLookbackBars]  default 60
 * @returns {{length: number, time: Float64Array, open: Float64Array, high: Float64Array, low: Float64Array,
 *   close: Float64Array, volume: Float64Array, rawOpen: Float64Array, rawHigh: Float64Array,
 *   rawLow: Float64Array, rawClose: Float64Array, offset: Float64Array, contract: Uint16Array,
 *   contracts: string[], rolls: Array<Object>, stoppedBefore: (Object|null), minAdjustedLow: number}}
 *   `open`..`close` are adjusted; `raw*` are the held contract's own prices; `contract[i]` indexes `contracts`.
 *   `rolls` lists each applied roll with its gap, the reference minute and both reference prices (the prices a roll
 *   cost is computed from). `stoppedBefore` is the first roll that was not applied because the held contract's data
 *   ended before it (the series ends there), or null.
 * @throws {BackAdjustError} BAD_ROLLS, BAD_BARS, MISSING_CONTRACT, NO_REFERENCE, NO_DATA_AFTER_ROLL
 */
function backAdjust({bars, rolls, initial, fromMs = -Infinity, toMs = Infinity,
    maxLookbackBars = MAX_LOOKBACK_BARS}) {
    if (!bars || typeof bars !== 'object') throw new BackAdjustError('BAD_BARS', 'bars must be an object');
    if (!Number.isFinite(maxLookbackBars) || maxLookbackBars < 1) {
        throw new BackAdjustError('BAD_ARGS', 'maxLookbackBars must be at least 1');
    }
    if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) {
        throw new BackAdjustError('BAD_ARGS', 'toMs must be after fromMs');
    }
    const first = initial !== undefined ? initial : rolls && rolls[0] && rolls[0].from;
    if (typeof first !== 'string') {
        throw new BackAdjustError('BAD_ROLLS', 'no starting contract: pass initial or a roll');
    }
    checkRolls(rolls, first);
    const names = [first, ...rolls.map((r) => r.to)];
    for (const name of new Set(names)) {
        if (!Object.prototype.hasOwnProperty.call(bars, name)) {
            throw new BackAdjustError('MISSING_CONTRACT', `no bars for contract ${name}`);
        }
        checkStore(name, bars[name]);
    }
    const contracts = [...new Set(names)];

    const out = {time: [], open: [], high: [], low: [], close: [], volume: [], rawOpen: [], rawHigh: [],
        rawLow: [], rawClose: [], offset: [], contract: []};
    const applied = [];
    let stoppedBefore = null;
    let offset = 0;
    let minAdjustedLow = Infinity;

    for (let k = 0; k <= rolls.length; k++) {
        const name = names[k];
        const store = bars[name];
        const segEnd = k < rolls.length ? Math.min(rolls[k].atMs, toMs) : toMs;
        const index = contracts.indexOf(name);
        const segStart = k === 0 ? fromMs : Math.max(fromMs, rolls[k - 1].atMs);
        for (let i = lowerBound(store, segStart); i < store.length && store.time[i] < segEnd; i++) {
            const adj = (v) => v + offset;
            out.time.push(store.time[i]);
            out.open.push(adj(store.open[i]));
            out.high.push(adj(store.high[i]));
            out.low.push(adj(store.low[i]));
            out.close.push(adj(store.close[i]));
            out.volume.push(store.volume[i]);
            out.rawOpen.push(store.open[i]);
            out.rawHigh.push(store.high[i]);
            out.rawLow.push(store.low[i]);
            out.rawClose.push(store.close[i]);
            out.offset.push(offset);
            out.contract.push(index);
            minAdjustedLow = Math.min(minAdjustedLow, adj(store.low[i]));
        }
        if (k === rolls.length || rolls[k].atMs >= toMs) break;

        const roll = rolls[k];
        const next = bars[roll.to];
        // The held contract's data ends before the roll: the series ends here. This reads only whether the data
        // goes on, never a price at or after the roll.
        if (lowerBound(store, roll.atMs) >= store.length) {
            stoppedBefore = {...roll};
            break;
        }
        if (lowerBound(next, roll.atMs) >= next.length) {
            throw new BackAdjustError('NO_DATA_AFTER_ROLL',
                `${roll.to} has no bar at or after its roll at ${new Date(roll.atMs).toISOString()}`);
        }
        const ref = referenceBars(store, next, roll.atMs, maxLookbackBars);
        if (ref === null) {
            throw new BackAdjustError('NO_REFERENCE', `${roll.from} and ${roll.to} share no minute in the ` +
                `${maxLookbackBars} minutes before the roll at ${new Date(roll.atMs).toISOString()}`);
        }
        const fromPrice = store.close[ref.i];
        const toPrice = next.close[ref.j];
        const minuteGap = fromPrice - toPrice;
        // A caller-given gap (a roll's `gap`, e.g. a CME settlement spread) replaces the minute's; a roll without one
        // keeps the minute rule and its record is unchanged.
        const given = roll.gap !== undefined;
        const gap = given ? roll.gap : minuteGap;
        offset += gap;
        const record = {atMs: roll.atMs, from: roll.from, to: roll.to, refTimeMs: store.time[ref.i], fromPrice,
            toPrice, gap, offsetAfter: offset};
        applied.push(given ? Object.assign(record, {minuteGap, gapSource: 'given'}) : record);
    }

    const f64 = (a) => Float64Array.from(a);
    return {
        length: out.time.length, time: f64(out.time), open: f64(out.open), high: f64(out.high), low: f64(out.low),
        close: f64(out.close), volume: f64(out.volume), rawOpen: f64(out.rawOpen), rawHigh: f64(out.rawHigh),
        rawLow: f64(out.rawLow), rawClose: f64(out.rawClose), offset: f64(out.offset),
        contract: Uint16Array.from(out.contract), contracts, rolls: applied, stoppedBefore, minAdjustedLow,
    };
}

module.exports = {backAdjust, BackAdjustError, MAX_LOOKBACK_BARS};
