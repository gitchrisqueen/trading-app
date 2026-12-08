/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Front-month roll SCHEDULE for CME futures (issue #424 part 424a, rule in docs/research/futures-session-model.md
 * section 4): which contract is held on each trade date. Schedule only: no back-adjustment, no fills on the held
 * contract and no roll cost (part 424b).
 *
 * The rule:
 *   - The held contract is the one with the highest volume, decided at the close of a session and effective at the
 *     next session's open. Roll to the next contract (by last trading day) when its volume in the session just ended
 *     is above the held contract's. Once rolled, never roll back.
 *   - A contract on one of its last `refuseDays` trade dates (counted back from its last trading day, or from its first
 *     notice day for gold) is never held. If the volume rule has not rolled by then, the roll is forced.
 *   - The decision uses only volume known at the session close.
 *   - The first held contract (no `initial`) is the volume leader of the first trade date among the contracts with
 *     at least `refuseDays` trade dates left (after that date), so a leader inside its last days is skipped. It
 *     reads the first loaded date's own session volume, known only at that session's close: a one-session look-ahead
 *     on the choice of the start contract alone, because no earlier session is loaded. Every later roll uses only
 *     prior-close volume.
 * Refusals reuse `ExpiryError` from datedfutures.js (docs/dated-futures.md).
 */
'use strict';

const {ExpiryError} = require('./datedfutures');
const {PRODUCTS, parseSymbol} = require('./cmecontracts');
const {parseTradeDate} = require('./cmesessions');

/** Trade dates inside a contract's last N (docs/cme-sessions.md; a design default, untested). */
const REFUSE_DAYS = 5;

function anchorOf(symbol, contract) {
    const root = parseSymbol(symbol).root;
    const key = PRODUCTS[root].rollAnchor;
    const date = contract && contract[key];
    if (!date) throw new ExpiryError(`contract ${symbol} needs ${key} to be scheduled`, 'NO_EXPIRY_DATE');
    parseTradeDate(date);
    return date;
}

/**
 * The held contract on every trade date and the rolls between them.
 * @param {{tradeDates: string[], volumes: Object<string, Object<string, number>>,
 *          contracts: Object<string, {lastTradeDate: string, firstNoticeDate?: string}>,
 *          refuseDays?: number, initial?: string}} p
 *   `tradeDates` are the dates the data has, ascending; `volumes[date][symbol]` is a session's volume; a symbol
 *   with no entry has volume 0. `contracts` must hold only the cycle to be held (ES and NQ: H, M, U, Z; GC: G, J,
 *   M, Q, Z): the next contract is the next one LISTED, so an illiquid month left in is rolled into and out of.
 *   A contract whose anchor date is after the last trade date is never refused (days left are unknown), so pass
 *   dates that reach past the last roll.
 * @returns {{refuseDays: number, held: Array<{tradeDate, contract}>, rolls: Array<{decisionDate, effectiveDate, from,
 *            to, reason: 'volume'|'forced', fromVolume: number, toVolume: number}>}}
 * @throws {ExpiryError} when no tradable contract is left (codes NO_NEXT_CONTRACT, CONTRACT_EXPIRING, NO_EXPIRY_DATE)
 */
function frontMonthSchedule({tradeDates, volumes, contracts, refuseDays = REFUSE_DAYS, initial}) {
    if (!Array.isArray(tradeDates) || tradeDates.length === 0) {
        throw new RangeError('tradeDates must be a non-empty array');
    }
    if (!Number.isInteger(refuseDays) || refuseDays < 0) {
        throw new RangeError('refuseDays must be a whole number, 0 or more');
    }
    tradeDates.forEach((d, i) => {
        parseTradeDate(d);
        if (i > 0 && d <= tradeDates[i - 1]) {
            throw new RangeError(`tradeDates must ascend, ${d} is not after ${tradeDates[i - 1]}`);
        }
    });
    for (const [symbol, c] of Object.entries(contracts)) {
        if (!c || typeof c.lastTradeDate !== 'string') {
            throw new ExpiryError(`contract ${symbol} needs lastTradeDate to be scheduled`, 'NO_EXPIRY_DATE');
        }
    }
    const order = Object.keys(contracts)
        .sort((a, b) => contracts[a].lastTradeDate.localeCompare(contracts[b].lastTradeDate));
    const anchors = new Map(order.map((s) => [s, anchorOf(s, contracts[s])]));
    const volume = (date, symbol) => ((volumes[date] || {})[symbol]) || 0;
    const daysLeft = (symbol, date) => {
        const anchor = anchors.get(symbol);
        if (anchor > tradeDates[tradeDates.length - 1]) return Infinity;
        return tradeDates.filter((d) => d > date && d <= anchor).length;
    };
    // `date` itself counts: with refuseDays 5 the 5th-from-last trade date is the first one refused.
    const refused = (symbol, date) => daysLeft(symbol, date) < refuseDays;
    const first = tradeDates[0];
    // Without `initial`: the volume leader of the first date among the contracts that may be held that day, so an
    // expiring leader is skipped (issue #560); with no such contract, an expiring one with volume refuses.
    const traded = initial ? [] : order.filter((s) => volume(first, s) > 0);
    const start = initial || traded.filter((s) => !refused(s, first))
        .sort((a, b) => volume(first, b) - volume(first, a) || a.localeCompare(b))[0];
    if (!start && traded.length > 0) {
        throw new ExpiryError(`every contract with volume on ${first} is inside its last ${refuseDays} days`,
            'CONTRACT_EXPIRING');
    }
    if (!start || !anchors.has(start)) throw new ExpiryError(`no contract to start on ${first}`, 'NO_NEXT_CONTRACT');
    if (refused(start, first)) throw new ExpiryError(`${start} is inside its last ${refuseDays} days on ${first}`,
        'CONTRACT_EXPIRING');
    const held = [];
    const rolls = [];
    let current = start;
    tradeDates.forEach((date, i) => {
        held.push({tradeDate: date, contract: current});
        if (i === tradeDates.length - 1) return;
        const next = tradeDates[i + 1];
        const to = order[order.indexOf(current) + 1];
        let reason = null;
        if (to && volume(date, to) > volume(date, current)) reason = 'volume';
        else if (refused(current, next)) reason = 'forced';
        if (!reason) return;
        if (!to) {
            throw new ExpiryError(`${current} must roll on ${next} but no later contract is listed`,
                'NO_NEXT_CONTRACT');
        }
        if (refused(to, next)) {
            throw new ExpiryError(`${to} is inside its last ${refuseDays} days on ${next}`, 'CONTRACT_EXPIRING');
        }
        rolls.push({decisionDate: date, effectiveDate: next, from: current, to, reason,
            fromVolume: volume(date, current), toVolume: volume(date, to)});
        current = to;
    });
    return {refuseDays, held, rolls};
}

/** The contract held on a trade date, from a schedule. Throws on a date the schedule does not cover. */
function heldOn(schedule, date) {
    const row = schedule.held.find((h) => h.tradeDate === date);
    if (!row) throw new RangeError(`trade date ${date} is not in the schedule`);
    return row.contract;
}

module.exports = {REFUSE_DAYS, frontMonthSchedule, heldOn};
