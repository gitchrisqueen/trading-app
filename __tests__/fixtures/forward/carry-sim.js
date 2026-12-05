/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * A faithful stand-in for the carry paper runner, for the evaluation tests: synthetic public data, and the records
 * that a runner would append (decisions, fills, snapshots, the end) built with the frozen carry functions and the
 * paper-account module. `append(kind, record)` is the ledger's (a real ledger, or `memoryLedger()`).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pa = require('../../../src/forward/paperaccount');
const carry = require('../../../src/strategies/carry');
const tsmom = require('../../../src/strategies/tsmom');

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const SPEC = {inverse: true, contractSize: 10};
const POINT0_MS = Date.UTC(2026, 11, 9, 8);

/** Synthetic 1-minute bars and hourly funding rows from `startMs` to `endMs` (the bar at `endMs` included). */
function makeData({startMs, endMs, price, rate}) {
    const bars = [];
    for (let t = startMs; t <= endMs; t += MIN) {
        bars.push({time_ms: t, open: price(t), close: price(t + MIN)});
    }
    const fundingRows = [];
    for (let h = Math.ceil(startMs / HOUR) * HOUR + HOUR; h <= endMs + HOUR; h += HOUR) {
        fundingRows.push({time_ms: h, interest_1h: rate(h)});
    }
    return {bars, fundingRows};
}

const wave = (t) => Math.round((30000 + 1500 * Math.sin(t / (7 * DAY) * 2 * Math.PI) +
    3 * Math.sin(t / MIN * 0.37)) * 2) / 2;

/** In-memory stand-in for a ledger: `append` returns the line with its `seq`, and the records are kept by kind. */
function memoryLedger() {
    const records = {decision: [], paperFill: [], snapshot: [], alert: [], stopped: []};
    let seq = 1;
    return {records, append(kind, record) {
        const line = Object.assign({seq: seq++, kind}, record);
        records[kind].push(line);
        return line;
    }};
}

/**
 * Run the rule from point 0 for `days` days and end it at P (an `end` snapshot, the closing fill if short, `stopped`).
 * Options: `skipDecisions` (set of day indexes with no decision), `stop` (`{cause, afterDays}`: end the attempt early
 * at that daily point with a `stopped` record and no closing fill, a dead-runner shape when `cause` is null).
 * @returns {{c: {decisions: Array, fills: Array}, endMs: number}}
 */
function simulate({append, data, point0Ms = POINT0_MS, days, skipDecisions = new Set(), stop = null}) {
    const byTime = new Map(data.bars.map((b) => [b.time_ms, b]));
    const params = carry.resolveParams({});
    const c = {decisions: [], fills: []};
    let account = pa.newAccount(1);
    let peaks = null;
    let lastSnap = null;
    const lastDay = stop ? stop.afterDays : days;
    const snapshotAt = (p, reason) => {
        account = pa.advance(account, {fundingRows: data.fundingRows, bars: data.bars, toMs: p});
        const mark = byTime.get(p - MIN);
        const s = pa.snapshotOf(account, {markPrice: mark.close, markBarMs: mark.time_ms, peaks});
        peaks = {peakEquityUsd: s.peakEquityUsd, peakEquityBtc: s.peakEquityBtc};
        const line = append('snapshot', {atMs: p + 5000, reason, pointMs: p, markBarMs: s.markBarMs,
            markPrice: s.markPrice, balanceBtc: s.balanceBtc, equityBtc: s.equityBtc, equityUsd: s.equityUsd,
            unrealizedBtc: s.unrealizedBtc, positionUsd: s.positionUsd, averagePrice: s.averagePrice,
            realizedBtcCum: s.realizedBtcCum, feesBtcCum: s.feesBtcCum, fundingBtcCum: s.fundingBtcCum,
            fundingThroughMs: s.fundingThroughMs, pendingFundingHours: s.pendingFundingHours.slice(0, 72),
            peakEquityUsd: s.peakEquityUsd, peakEquityBtc: s.peakEquityBtc, drawdownUsd: s.drawdownUsd,
            drawdownBtc: s.drawdownBtc});
        lastSnap = line;
        return {s, mark, line};
    };
    const fillRecord = (cause, p, decisionSeq, bar, side, amount) => {
        const done = pa.applyFill(account, {side, amountUsd: amount, bar, cause});
        account = done.account;
        const f = done.fill;
        const line = append('paperFill', {atMs: p + 90000, cause, pointMs: p, decisionSeq, barMs: f.barMs,
            laterBar: false, side, amount, open: f.open, fillPrice: f.fillPrice, slippageTicks: 2, tickSize: 0.5,
            feeRate: 0.00035, feeBtc: f.feeBtc, realizedBtc: f.realizedBtc, positionAfter: f.positionAfter,
            averagePriceAfter: f.averagePriceAfter, retries: 0});
        return {line, fill: f};
    };
    for (let day = 0; day < lastDay; day++) {
        const p = point0Ms + day * DAY;
        const {s: snap, mark} = snapshotAt(p, 'daily');
        if (skipDecisions.has(day)) {
            continue;
        }
        const rows = data.fundingRows.filter((r) => r.time_ms > p - 7 * DAY && r.time_ms <= p);
        const sig = carry.signal(rows, p, params);
        const position = account.positionUsd;
        const equity = snap.equityBtc;
        const skip = sig.reason !== null;
        const dir = skip ? null : carry.direction(sig.annualised, position < 0, params);
        const target = skip ? position : tsmom.targetPosition({direction: dir, weight: params.weight, equity,
            price: mark.close, spec: SPEC});
        const d = skip ? {trade: false, reason: 'coverage'} : tsmom.rebalanceDecision({current: position, target,
            equityUnits: tsmom.oneTimesEquity({equity, price: mark.close, spec: SPEC}), band: params.rebalanceBand});
        const side = d.trade ? (target > position ? 'buy' : 'sell') : null;
        const action = skip ? 'skip' : d.trade ? 'trade' : 'hold';
        const decision = append('decision', {atMs: p + 30000, pointMs: p, barMs: mark.time_ms, price: mark.close,
            rowsUsed: sig.rows, coverage: sig.coverage, annualisedFunding: sig.annualised, equityBtc: equity,
            positionBefore: position, direction: dir, target, action, reason: d.reason,
            orderAmount: d.trade ? Math.abs(target - position) : 0, side,
            fundingRows: rows.map((r) => ({time_ms: r.time_ms, interest_1h: r.interest_1h})),
            lastRowMs: rows.length ? rows[rows.length - 1].time_ms : null, balanceBtc: snap.balanceBtc, retries: 0,
            clockSkewMs: 0});
        c.decisions.push({time: p, action, current_position: position, target_position: target});
        if (d.trade) {
            const {fill} = fillRecord('rebalance', p, decision.seq, byTime.get(p), side, Math.abs(target - position));
            c.fills.push({type: 'fill', time: p, direction: side, amount: fill.amount, position: fill.positionAfter});
        }
    }
    const endMs = point0Ms + lastDay * DAY;
    if (stop) {
        if (stop.cause) {
            append('stopped', {atMs: endMs - DAY + 600000, cause: stop.cause, positionUsd: account.positionUsd,
                closeFillSeq: null, lastSnapshotSeq: lastSnap.seq});
        }
        return {c, endMs};
    }
    const {s: end, line: endSnap} = snapshotAt(endMs, 'end');
    let closeSeq = null;
    if (end.positionUsd < 0) {
        closeSeq = fillRecord('end', endMs, null, byTime.get(endMs), 'buy', -end.positionUsd).line.seq;
    }
    append('stopped', {atMs: endMs + 120000, cause: 'end', positionUsd: account.positionUsd, closeFillSeq: closeSeq,
        lastSnapshotSeq: endSnap.seq});
    return {c, endMs};
}

/** Write `data` as the files a run config names: 1-minute CSV and manifest, and the hourly funding CSV. */
function writeDataFiles(dir, data) {
    const rows = data.bars.map((b) => [b.time_ms, b.open, Math.max(b.open, b.close) + 1, Math.min(b.open, b.close) - 1,
        b.close, 1].join(','));
    const csv = `${['time_ms,open,high,low,close,volume'].concat(rows).join('\n')}\n`;
    const bars = path.join(dir, 'bars.csv');
    fs.writeFileSync(bars, csv);
    const first = data.bars[0].time_ms;
    const last = data.bars[data.bars.length - 1].time_ms;
    const manifest = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifest, JSON.stringify({version: 1, instrument: 'BTC-PERPETUAL', resolution: '1',
        files: {'bars.csv': {rows: data.bars.length, expected: data.bars.length, gaps: 0,
            sha256: crypto.createHash('sha256').update(csv).digest('hex'), from_ms: first, to_ms: last}},
        first_bar_ms: first}));
    const funding = path.join(dir, 'funding.csv');
    const hourly = data.fundingRows.map((r) => [r.time_ms, 8 * r.interest_1h, r.interest_1h, 30000, 30000].join(','));
    fs.writeFileSync(funding, `${['time_ms,interest_8h,interest_1h,index_price,prev_index_price'].concat(hourly)
        .join('\n')}\n`);
    return {manifest, funding};
}

module.exports = {writeDataFiles, makeData, simulate, memoryLedger, wave, POINT0_MS, MIN, HOUR, DAY, SPEC};
