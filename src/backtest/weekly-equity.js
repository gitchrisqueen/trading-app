/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

const {WEEK_MS, weekCount, weekStartMs} = require('./metrics');
const {equityPoints} = require('./riskmetrics');

const BTC_EQUITY = 'btc_equity';
const dateOf = (time) => new Date(time).toISOString().slice(0, 10);

/** Mark at each Monday 00:00 UTC inside the run, and at the two clipped endpoints. */
function weeklyEquity(input) {
    const {from_ms: from, to_ms: to} = input.window;
    const start = weekStartMs(from);
    const points = equityPoints({...input, dayOffsetMs: 0})
        .filter(p => [p.time === from, p.time === to, (p.time - start) % WEEK_MS === 0].some(Boolean));
    const values = [];
    for (let i = 1; i < points.length; i++) {
        const prev = points[i - 1].equity;
        const value = points[i].equity / prev - 1;
        if (!(prev > 0) || !Number.isFinite(value)) return null;
        values.push(value);
    }
    return {basis: BTC_EQUITY, week_start: dateOf(start), values};
}

/** PR #205 timestamps each judged return at the end of its interval. */
function compoundJudgedDaily(doc, row) {
    const from = Date.parse(row.from);
    const to = Date.parse(row.to);
    if (!doc || doc.run_id !== row.run_id || doc.ledger_sha256 !== row.ledger_sha256 ||
        !/^[a-f0-9]{64}$/.test(doc.ledger_sha256) || !Array.isArray(doc.points) || !(from < to)) {
        return null;
    }
    const start = weekStartMs(from);
    const factors = new Array(weekCount(from, to)).fill(1);
    let last = from;
    for (const point of doc.points) {
        if (!point || typeof point.time !== 'string' || !Number.isFinite(point.r)) return null;
        const time = Date.parse(point.time);
        if (!(time > last && time <= to)) return null;
        const week = Math.ceil((time - start) / WEEK_MS) - 1;
        factors[week] *= 1 + point.r;
        last = time;
    }
    if (last !== to || !factors.every(Number.isFinite)) return null;
    return {basis: BTC_EQUITY, source: 'judged_carry', week_start: dateOf(start), values: factors.map(x => x - 1)};
}

function validWeeklyEquity(series) {
    const s = Object(series);
    const values = [].concat(s.values);
    return [
        series !== null && series !== undefined,
        s.basis === BTC_EQUITY,
        [undefined, 'judged_carry'].includes(s.source),
        /^\d{4}-\d{2}-\d{2}$/.test(s.week_start),
        new Date(s.week_start).getUTCDay() === 1,
        Array.isArray(s.values),
        values.length > 0,
        values.every(Number.isFinite),
    ].every(Boolean);
}

module.exports = {BTC_EQUITY, weeklyEquity, compoundJudgedDaily, validWeeklyEquity};
