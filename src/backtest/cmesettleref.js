/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The roll reference of the CME continuous series (issue #555, coordinator ruling of 2026-12-08, after #547): the gap
 * of each ES, NQ and GC roll is the FINAL settlement spread of the trade date the roll was decided in, old contract
 * minus new contract (`decisionDate` of the roll schedule). Pure functions: no file or network access.
 *
 *   - Fallback: when either contract has no final settlement for that trade date, the roll keeps the minute rule of
 *     backadjust.js (the last minute both contracts have a bar before the roll). Every fallback is counted.
 *   - Publication time (an assumption, documented in docs/cme-continuous.md): the converted settlements carry no
 *     publication time, and the dataset does not change, so a settlement is taken as published at a fixed US Central
 *     time on its trade date, per root: GC 12:35 CT, ES and NQ 15:30 CT. The value used is the dataset's final-flag
 *     settlement; the assumption is that it equals the price published at that time. The research-window statistics
 *     records support it (docs/research/cme-calendar-check.md); it cannot be checked on holdout rolls before they are
 *     read.
 *   - Causality: a settlement whose assumed publication time is at or after the roll (the new session's open, where
 *     the roll fills) is refused (`SETTLEMENT_AFTER_FILL`); nothing falls back silently in that case.
 *   - BTC dated rolls do not come here: they keep their rule (dateddata.js).
 */
'use strict';

const {ctToUtc, parseTradeDate, sessionBounds} = require('./cmesessions');

/** Assumed publication time of a settlement on its trade date, minutes after midnight US Central, per root. */
const PUBLISHED_AT_CT = Object.freeze({GC: 12 * 60 + 35, ES: 15 * 60 + 30, NQ: 15 * 60 + 30});
const RULE = 'final-settlement-spread';
const TRADE_DATE = /^\d{4}-\d{2}-\d{2}$/;

class SettleRefError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'SettleRefError';
        this.code = code;
    }
}

/**
 * Index of the FINAL settlements (stat_flags bit 0): `symbol|date` to price. A row without the flag is ignored. A row
 * dated on or after `lastDay` ('YYYY-MM-DD', the reader's last day) is refused: the reader never returns one. Two final
 * rows for one contract and date are refused (the converter keeps one; none would silently win).
 * @param {Array<{symbol, sessionDate, price, flags}>} rows  from futuresguard.js `loadFuturesSettlements`
 * @param {string} lastDay
 * @returns {Map<string, number>}
 */
function finalSettlements(rows, lastDay) {
    if (!Array.isArray(rows)) throw new SettleRefError('BAD_SETTLEMENTS', 'settlements must be an array of rows');
    if (typeof lastDay !== 'string' || !TRADE_DATE.test(lastDay)) {
        throw new SettleRefError('BAD_SETTLEMENTS', 'lastDay must be a YYYY-MM-DD date');
    }
    const index = new Map();
    for (const r of rows) {
        if (!r || typeof r.symbol !== 'string' || !TRADE_DATE.test(String(r.sessionDate))) {
            throw new SettleRefError('BAD_SETTLEMENTS', 'a settlement row needs symbol and sessionDate');
        }
        if (!(r.sessionDate < lastDay)) {
            throw new SettleRefError('HOLDOUT', `a settlement row dated ${r.sessionDate} is on or after ${lastDay}`);
        }
        if ((r.flags & 1) !== 1) continue;
        if (!(Number.isFinite(r.price) && r.price > 0)) {
            throw new SettleRefError('BAD_SETTLEMENTS', `the final settlement of ${r.symbol} on ${r.sessionDate} ` +
                'is not a positive number');
        }
        const key = `${r.symbol}|${r.sessionDate}`;
        if (index.has(key)) {
            throw new SettleRefError('BAD_SETTLEMENTS', `two final settlements for ${r.symbol} on ${r.sessionDate}`);
        }
        index.set(key, r.price);
    }
    return index;
}

/** Epoch ms at which the settlements of `root` for trade date `date` are assumed published. */
function assumedPublishedMs(root, date, publishedAtCt = PUBLISHED_AT_CT) {
    const minute = publishedAtCt[root];
    if (!Number.isInteger(minute) || minute < 0 || minute >= 24 * 60) {
        throw new SettleRefError('BAD_ROOT', `no publication time for root ${root}`);
    }
    const d = new Date(parseTradeDate(date));
    return ctToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), minute);
}

/**
 * The back-adjuster's roll list for a schedule under the settlement rule: each roll lands at the effective session's
 * open; a roll whose two contracts both have a final settlement on the decision date carries `gap` = old minus new
 * settlement; the others carry none (the minute rule). Also counts the rolls of each kind.
 * @param {Object} p
 * @param {string} p.root  ES, NQ or GC
 * @param {{rolls: Array<{decisionDate, effectiveDate, from, to}>}} p.schedule  `frontMonthSchedule` result
 * @param {Map<string, number>} p.settlements  from `finalSettlements`
 * @param {Object} [p.publishedAtCt]  default PUBLISHED_AT_CT
 * @returns {{rolls: Array<{atMs, from, to, gap?}>, reference: {rule, root, published_at_ct, rolls,
 *   from_settlement, fallbacks, fallback_rolls: Array<{decision_date, effective_date, from, to, missing}>}}}
 * @throws {SettleRefError} SETTLEMENT_AFTER_FILL when a settlement used is assumed published at or after the roll
 */
function settlementRolls({root, schedule, settlements, publishedAtCt = PUBLISHED_AT_CT}) {
    if (!(settlements instanceof Map)) throw new SettleRefError('BAD_SETTLEMENTS', 'settlements must be a Map');
    const minute = publishedAtCt[root];
    if (!Number.isInteger(minute) || minute < 0 || minute >= 24 * 60) {
        throw new SettleRefError('BAD_ROOT', `no publication time for root ${root}`);
    }
    const rolls = [];
    const fallbacks = [];
    for (const s of schedule.rolls) {
        const atMs = sessionBounds(s.effectiveDate).openMs;
        const oldPrice = settlements.get(`${s.from}|${s.decisionDate}`);
        const newPrice = settlements.get(`${s.to}|${s.decisionDate}`);
        if (oldPrice === undefined || newPrice === undefined) {
            const missing = [oldPrice === undefined ? s.from : null, newPrice === undefined ? s.to : null]
                .filter((x) => x !== null);
            fallbacks.push({decision_date: s.decisionDate, effective_date: s.effectiveDate, from: s.from, to: s.to,
                missing});
            rolls.push({atMs, from: s.from, to: s.to});
            continue;
        }
        const publishedMs = assumedPublishedMs(root, s.decisionDate, publishedAtCt);
        if (publishedMs >= atMs) {
            throw new SettleRefError('SETTLEMENT_AFTER_FILL', `the ${root} settlements of ${s.decisionDate} are ` +
                `assumed published at ${new Date(publishedMs).toISOString()}, not before the roll from ${s.from} ` +
                `to ${s.to} fills at ${new Date(atMs).toISOString()}`);
        }
        rolls.push({atMs, from: s.from, to: s.to, gap: oldPrice - newPrice});
    }
    const clock =`${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')} CT`;
    return {rolls, reference: {rule: RULE, root, published_at_ct: clock, rolls: rolls.length,
        from_settlement: rolls.length - fallbacks.length, fallbacks: fallbacks.length, fallback_rolls: fallbacks}};
}

module.exports = {PUBLISHED_AT_CT, RULE, SettleRefError, finalSettlements, assumedPublishedMs, settlementRolls};
