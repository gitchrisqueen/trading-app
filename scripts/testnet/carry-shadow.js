#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry shadow (issues #405 and #406): start checks, the daily decision and, in the order mode, the day's order
 * on Deribit's test network. Exactly one mode flag:
 *
 *   --preflight  run the start checks (src/testnet/startchecks.js) in order, print them, exit 0 when all pass
 *   --dry-run    run the start checks, then each day at 08:00 UTC decide by the frozen carry rule on the main
 *                market's funding and the test-network account's equity, price and position, and append one
 *                `decision` line and one `status` line to the order log
 *   --orders     as --dry-run, and send the day's order (below)
 *
 * --preflight and --dry-run build the test-network client without order methods, so they cannot order.
 *
 * The order mode:
 * - Before any order, the exchange position is compared with the last `position` line of the order log (0 for a new
 *   log): at the start, and again each day. A difference above 10 USD prints an ALERT line and halts the orders until
 *   a person checks it; the shadow keeps deciding and logging. The kill switch is the way back: it flattens the
 *   account and records the flat position, so the next start reconciles.
 * - One market order a day for the difference, in whole 10 USD contracts, labelled `carry-shadow|rebalance`. A buy
 *   is reduce-only and a sell only shortens, so the shadow never goes long.
 * - After the order it reads the fills and the position. A partly filled order gets one completion order
 *   (`carry-shadow|complete`); never a third. The position must then be within 10 USD of the target, or an ALERT.
 * - A refusal is recorded (`order_refused`) with an ALERT and not retried. A position that cannot be read after an
 *   order halts the orders.
 * - One decision per day: a day that already has a `decision` line in the log gets no second one and no order.
 * - The kill switch: while the file CARRY_SHADOW_KILL_FILE exists, the shadow closes the position with one
 *   reduce-only market order (`carry-shadow|close`) and exits 0. It is checked at the start and at least once a minute.
 *
 * The order log is src/orderlog.js at CARRY_SHADOW_LOG (an absolute path; its directory must exist and be writable
 * by its owner only; the file is created 0600), account label `carry`. Decision tries follow the paper runner's
 * timing: from 08:00:05 on a 10 s grid to 08:01:45, plus a final try at 08:01:50. A grid try decides only once the
 * funding row stamped 08:00 is out; the final try decides on the rows then held. A try whose host clock is more than
 * 5 s from either exchange's fails. No try succeeds: a `missed` STATUS.
 *
 * The main-market reader gets only its host and timeout: never the key. The key goes only to the test-network
 * client, which is built for exactly `test.deribit.com`.
 */

const fs = require('fs');
const path = require('path');

const {createPublicReader} = require('../../src/forward/publicreader');
const {createTestnetClient, INSTRUMENT} = require('../../src/testnet/testnetclient');
const {OrderLog, readOrderLog} = require('../../src/orderlog');
const shadow = require('../../src/testnet/carryshadow');
const checks = require('../../src/testnet/startchecks');

const SECOND_MS = 1000;
const DAY_MS = 24 * 3600 * SECOND_MS;
const TIMEOUT_MS = 10000;
/** Offsets after 08:00:00 of the decision tries: 08:00:05 to 08:01:45 every 10 s, then the final try at 08:01:50. */
const TRY_OFFSETS_MS = Object.freeze([...Array.from({length: 11}, (_, i) => (5 + 10 * i) * SECOND_MS),
    110 * SECOND_MS]);
const MODES = Object.freeze(['--preflight', '--dry-run', '--orders']);
const LABELS = Object.freeze({rebalance: 'carry-shadow|rebalance', complete: 'carry-shadow|complete',
    close: 'carry-shadow|close'});
const TOLERANCE_USD = 10;

function parseArgs(argv) {
    const unknown = argv.filter(a => !MODES.includes(a));
    if (unknown.length) {
        throw new Error(`unknown argument ${JSON.stringify(unknown[0])}`);
    }
    if (argv.length !== 1) {
        throw new Error('pass exactly one of --preflight, --dry-run or --orders');
    }
    return {mode: argv[0].slice(2)};
}

const alertLine = (message) => `ALERT carry-shadow | ${message}`;

/**
 * The order log at CARRY_SHADOW_LOG as `{record(kind, fields), read()}`. Throws on a bad path or directory. A last
 * line left without its newline is ended, and each ALERT of the reader is printed once.
 */
function openLog(env, {clock, alert}) {
    const file = env.CARRY_SHADOW_LOG;
    if (typeof file !== 'string' || !path.isAbsolute(file)) {
        throw new Error(`CARRY_SHADOW_LOG must be an absolute path; got ${JSON.stringify(file)}`);
    }
    const dir = fs.statSync(path.dirname(file));
    if (!dir.isDirectory() || (dir.mode & 0o022) !== 0) {
        throw new Error('the order log\'s directory must be a directory that only its owner can write (0700)');
    }
    const log = OrderLog.fromEnv({ORDER_LOG_FILE: file, ORDER_LOG_ACCOUNT: 'carry'}, {now: () => clock.now(),
        secrets: [env.CARRY_SHADOW_CLIENT_ID, env.CARRY_SHADOW_CLIENT_SECRET]});
    log.endPartialLine();
    const seen = new Set();
    const once = (line) => {
        if (!seen.has(line)) {
            seen.add(line);
            alert(line);
        }
    };
    return {record: (kind, fields) => log.record(kind, fields), read: () => readOrderLog(file, {alert: once})};
}

async function timed(serverMs, clock) {
    const before = clock.now();
    const ms = await serverMs();
    return {serverMs: ms, before, after: clock.now()};
}

/** Runs the start checks in order; stops at the first refusal. Returns the clients when all pass. */
async function startChecks({env, deps, clock, log, orders = false}) {
    const run = async (name, fn) => {
        const r = await fn();
        log(`start check ${name}: ${r.ok ? 'ok' : `REFUSED: ${r.reason}`}`);
        return r.ok;
    };
    const orderHost = env.CARRY_SHADOW_ORDER_HOST;
    const marketHost = env.CARRY_SHADOW_MARKET_HOST;
    let reader;
    let testnet;
    const ok = await run('order host', () => checks.checkOrderHost(orderHost)) &&
        await run('market host', () => checks.checkMarketHost(marketHost)) &&
        await run('key', () => checks.checkKey(env)) &&
        await run('clock', async () => {
            reader = deps.createPublicReader({host: marketHost, timeoutMs: TIMEOUT_MS});
            testnet = deps.createTestnetClient({host: orderHost, clientId: env.CARRY_SHADOW_CLIENT_ID,
                clientSecret: env.CARRY_SHADOW_CLIENT_SECRET, timeoutMs: TIMEOUT_MS, env, orders});
            return checks.checkClock(await timed(async () => (await reader.serverTime()).ms, clock));
        }) &&
        await run('test-network clock', async () => checks.checkClock(await timed(() => testnet.serverTime(),
            clock))) &&
        await run('account', async () => checks.checkAccount(await testnet.accountSummary(),
            env.CARRY_SHADOW_ACCOUNT));
    return {ok, reader, testnet};
}

/** Sleeps until `t`; returns true early when `killed()` turns true. */
async function sleepUntil(t, {clock, sleep, killed = () => false}) {
    for (let now = clock.now(); now < t; now = clock.now()) {
        if (killed()) {
            return true;
        }
        await sleep(Math.min(t - now, 60 * SECOND_MS));
    }
    return killed();
}

/** The decision tries for one daily point. Returns `{decision, lastRowMs}`, `{error}` or `{killed: true}`. */
async function decideDay(point, {reader, testnet, clock, sleep, log, killed}) {
    let error = 'no try ran';
    for (const [i, offset] of TRY_OFFSETS_MS.entries()) {
        if (await sleepUntil(point + offset, {clock, sleep, killed})) {
            return {killed: true};
        }
        const final = i === TRY_OFFSETS_MS.length - 1;
        try {
            const c = checks.checkClock(await timed(async () => (await reader.serverTime()).ms, clock));
            const t = c.ok ? checks.checkClock(await timed(() => testnet.serverTime(), clock)) : c;
            if (!t.ok) {
                error = t.reason;
                continue;
            }
            const rows = await reader.fundingRows({fromMs: point - shadow.PARAMS.lookbackDays * DAY_MS, toMs: point});
            const lastRowMs = rows.length ? rows[rows.length - 1].time_ms : null;
            if (!final && lastRowMs !== point) {
                error = 'the funding row stamped 08:00 was not out';
                continue;
            }
            const price = await testnet.closeAt(point - 60 * SECOND_MS);
            if (price === null) {
                error = 'the test network has no 07:59 bar';
                continue;
            }
            const summary = await testnet.accountSummary();
            const position = await testnet.position();
            return {lastRowMs, decision: shadow.decide({now: point, fundingRows: rows, equity: summary.equity, price,
                position: position.size})};
        } catch (e) {
            error = e.message;
            if (e.alert) {
                log(alertLine(e.message));
            }
        }
    }
    return {error};
}

/** The position of the last `position` line of the log; 0 when there is none (a new log is a flat account). */
function loggedPosition(lines) {
    const last = lines.filter(l => l.kind === 'position' && Number.isFinite(l.position)).pop();
    return last ? last.position : 0;
}

/** null when the exchange position matches the log's within 10 USD; else the halt reason, printed as an ALERT. */
function drift(position, {orderLog, log}) {
    const logged = loggedPosition(orderLog.read());
    if (Math.abs(position - logged) <= TOLERANCE_USD) {
        return null;
    }
    const reason = `the exchange position ${position} USD differs from the order log's ${logged} USD by more than ` +
        `${TOLERANCE_USD} USD`;
    log(alertLine(`${reason}: no order until a person checks it (the kill switch flattens and records it)`));
    return reason;
}

/** The exchange position in USD, or null (with an ALERT) when it cannot be read. */
async function readPosition({testnet, log}) {
    try {
        return (await testnet.position()).size;
    } catch (e) {
        log(alertLine(`the position could not be read: ${e.message}`));
        return null;
    }
}

/** One market order from position `from` to `to`, recorded in the log. Never retried. */
async function sendOrder({testnet, orderLog, log}, {from, to, label}) {
    const side = to > from ? 'buy' : 'sell';
    const amount = Math.abs(to - from);
    // A buy only reduces a short and a close only reduces: the shadow never goes long
    const reduceOnly = side === 'buy' || to === 0;
    const base = {source: 'call', action: 'place', instrument: INSTRUMENT, label, side, type: 'market', amount};
    orderLog.record('order_sent', base);
    let o;
    try {
        o = await testnet.order({side, amount, label, reduceOnly});
    } catch (e) {
        orderLog.record('order_refused', Object.assign({}, base, {reason: e.message}));
        log(alertLine(`${label}: ${side} ${amount} USD was refused (${e.message}); no retry`));
        return {refused: e.message};
    }
    const done = Object.assign({}, base, {order_id: o.order_id, state: o.order_state, filled_amount: o.filled_amount,
        average_price: o.average_price});
    orderLog.record('order_accepted', done);
    let filled = o.filled_amount;
    try {
        const f = await testnet.fills(o.order_id);
        filled = f.amount;
        if (f.amount > 0) {
            orderLog.record('fill', Object.assign({}, done, {filled_amount: f.amount, average_price: f.averagePrice}));
        }
    } catch (e) {
        log(alertLine(`${label}: the fills could not be read (${e.message}); the order's filled amount is used`));
    }
    return {filled, partial: filled > 0 && filled < amount};
}

/** The day's order, its completion when partly filled, and the confirmation. Returns the STATUS fields. */
async function rebalance(d, ctx) {
    const target = d.target_position;
    const first = await sendOrder(ctx, {from: d.current_position, to: target, label: LABELS.rebalance});
    let pos = await readPosition(ctx);
    // Any residual of a partly filled order is completed, even one contract: positions are whole contracts
    if (pos !== null && first.partial && pos !== target) {
        await sendOrder(ctx, {from: pos, to: target, label: LABELS.complete});
        pos = await readPosition(ctx);
    }
    if (pos === null) {
        return {outcome: 'unconfirmed', halt: 'the position after the order could not be read',
            detail: 'the position after the order could not be read'};
    }
    const within = Math.abs(target - pos) <= TOLERANCE_USD;
    ctx.orderLog.record('position', {source: shadow.SOURCE, mode: ctx.mode, point_ms: d.time, instrument: INSTRUMENT,
        position: pos, target, reason: within ? 'confirmed' : 'off target'});
    if (within) {
        return {outcome: 'filled', position: pos, detail: 'position confirmed within 10 USD of the target'};
    }
    const detail = `the position ${pos} USD is not within ${TOLERANCE_USD} USD of the target ${target} USD`;
    ctx.log(alertLine(detail));
    return {outcome: first.refused ? 'refused' : 'off target', position: pos, detail: first.refused || detail};
}

/** The kill switch: one reduce-only market order to flat, the position recorded. Returns the exit code. */
async function killSwitch(ctx) {
    ctx.log('carry-shadow: the kill switch file exists: closing the position with one reduce-only market order');
    const pos = await readPosition(ctx);
    if (pos === null) {
        return 1;
    }
    let after = pos;
    if (pos !== 0) {
        await sendOrder(ctx, {from: pos, to: 0, label: LABELS.close});
        after = await readPosition(ctx);
    }
    if (after !== null) {
        ctx.orderLog.record('position', {source: shadow.SOURCE, mode: ctx.mode, instrument: INSTRUMENT,
            position: after, target: 0, reason: 'kill switch'});
    }
    if (after !== 0) {
        ctx.log(alertLine(`the kill switch did not close the position (now ${after} USD)`));
        return 1;
    }
    ctx.log('carry-shadow: the kill switch closed the position; exiting');
    return 0;
}

/**
 * The daily loop of --dry-run and --orders. `days` bounds it (tests); default forever. Returns the exit code.
 * `killed` is the kill switch (the order mode only).
 */
async function run({mode, reader, testnet, orderLog, clock, sleep, log, days = Infinity, killed = () => false}) {
    const ctx = {mode, testnet, orderLog, log};
    let halt = null;
    if (mode === 'orders') {
        if (killed()) {
            return killSwitch(ctx);
        }
        const pos = await readPosition(ctx);
        halt = pos === null ? null : drift(pos, ctx);
    }
    const now = clock.now();
    let point = shadow.decisionPoint(now);
    if (now > point + TRY_OFFSETS_MS[TRY_OFFSETS_MS.length - 1]) {
        point += DAY_MS;
    }
    for (let n = 0; n < days; n++, point += DAY_MS) {
        if (orderLog.read().some(l => l.kind === 'decision' && l.point_ms === point)) {
            log(`carry-shadow: ${new Date(point).toISOString()} already has a decision line in the order log; ` +
                'no second decision and no order');
            if (await sleepUntil(point + TRY_OFFSETS_MS[TRY_OFFSETS_MS.length - 1], {clock, sleep, killed})) {
                return killSwitch(ctx);
            }
            continue;
        }
        const r = await decideDay(point, {reader, testnet, clock, sleep, log, killed});
        if (r.killed) {
            return killSwitch(ctx);
        }
        let out = {};
        if (r.decision) {
            orderLog.record('decision', shadow.decisionLine(r.decision, {mode, lastRowMs: r.lastRowMs}));
            if (mode === 'orders') {
                halt = halt || drift(r.decision.current_position, ctx);
                if (halt) {
                    out = {outcome: 'halted', detail: halt};
                } else if (r.decision.action === 'trade') {
                    out = await rebalance(r.decision, ctx);
                    halt = out.halt || null;
                }
            }
        }
        const status = shadow.statusLine({mode, pointMs: point, decision: r.decision, error: r.error,
            outcome: out.outcome, position: out.position, detail: out.detail});
        orderLog.record('status', status);
        log(shadow.statusText(status));
    }
    return 0;
}

/** Waits `ms` on the real timer. */
const realSleep = (ms) => new Promise(r => setTimeout(r, ms));

const DEFAULT_DEPS = Object.freeze({createPublicReader, createTestnetClient, openLog, exists: fs.existsSync});

/** @returns {Promise<number>} the exit code: 0 ok, 1 a start check refused or a failed kill switch, 2 bad setup */
async function main({argv, env = process.env, deps = {}, clock = Date, sleep = realSleep, log = console.log,
    days} = {}) {
    const d = Object.assign({}, DEFAULT_DEPS, deps);
    let args;
    let orderLog;
    let killFile;
    try {
        args = parseArgs(argv);
        if (args.mode === 'orders') {
            killFile = env.CARRY_SHADOW_KILL_FILE;
            if (typeof killFile !== 'string' || !path.isAbsolute(killFile)) {
                throw new Error(`CARRY_SHADOW_KILL_FILE must be an absolute path; got ${JSON.stringify(killFile)}`);
            }
        }
        if (args.mode !== 'preflight') {
            orderLog = d.openLog(env, {clock, alert: log});
        }
    } catch (e) {
        log(`carry-shadow: ${e.message}`);
        return 2;
    }
    const s = await startChecks({env, deps: d, clock, log, orders: args.mode === 'orders'}).catch((e) => {
        log(e.alert ? alertLine(e.message) : `carry-shadow: a start check failed: ${e.message}`);
        return {ok: false};
    });
    if (!s.ok) {
        return 1;
    }
    if (args.mode === 'preflight') {
        log('carry-shadow: preflight passed; no order was placed and nothing was logged');
        return 0;
    }
    return run({mode: args.mode, reader: s.reader, testnet: s.testnet, orderLog, clock, sleep, log, days,
        killed: killFile ? () => d.exists(killFile) : () => false});
}

module.exports = {main, parseArgs, openLog, startChecks, decideDay, run, realSleep, TRY_OFFSETS_MS, TIMEOUT_MS,
    LABELS};

/* istanbul ignore next */
if (require.main === module) {
    main({argv: process.argv.slice(2)}).then((code) => {
        process.exitCode = code;
    }, (e) => {
        console.error(`carry-shadow: ${e.message}`);
        process.exitCode = 2;
    });
}
