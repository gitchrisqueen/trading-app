#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry shadow, part 1 (issue #405): start checks and the daily decision. It places no order in any mode; the
 * order path is part 2 (#406), and until it exists a start without a mode flag is refused.
 *
 *   --preflight  run the start checks (src/testnet/startchecks.js) in order, print them, exit 0 when all pass
 *   --dry-run    run the start checks, then each day at 08:00 UTC decide by the frozen carry rule on the main
 *                market's funding and the test-network account's equity, price and position, and append one
 *                `decision` line and one STATUS line to the order log (CARRY_SHADOW_LOG, an absolute path)
 *
 * Decision tries follow the paper runner's timing: from 08:00:05 on a 10 s grid to 08:01:45, plus a final try at
 * 08:01:50. A grid try decides only once the funding row stamped 08:00 is out; the final try decides on the rows
 * then held. A try whose host clock is more than 5 s from the exchange's fails. No try succeeds: a `missed` STATUS.
 *
 * The main-market reader gets only its host and timeout: never the key. The key goes only to the test-network
 * client, which is built for exactly `test.deribit.com` and has no order method.
 */

const {createPublicReader} = require('../../src/forward/publicreader');
const {createTestnetClient} = require('../../src/testnet/testnetclient');
const {createJsonlWriter} = require('../../src/testnet/orderlog');
const shadow = require('../../src/testnet/carryshadow');
const checks = require('../../src/testnet/startchecks');

const SECOND_MS = 1000;
const DAY_MS = 24 * 3600 * SECOND_MS;
const TIMEOUT_MS = 10000;
/** Offsets after 08:00:00 of the decision tries: 08:00:05 to 08:01:45 every 10 s, then the final try at 08:01:50. */
const TRY_OFFSETS_MS = Object.freeze([...Array.from({length: 11}, (_, i) => (5 + 10 * i) * SECOND_MS),
    110 * SECOND_MS]);

function parseArgs(argv) {
    const modes = argv.filter(a => a === '--preflight' || a === '--dry-run');
    const unknown = argv.filter(a => a !== '--preflight' && a !== '--dry-run');
    if (unknown.length) {
        throw new Error(`unknown argument ${JSON.stringify(unknown[0])}`);
    }
    if (modes.length !== 1) {
        throw new Error('pass exactly one of --preflight or --dry-run: the order mode is part 2 (#406)');
    }
    return {mode: modes[0].slice(2)};
}

/** Runs the start checks in order; stops at the first refusal. Returns the clients when all pass. */
async function startChecks({env, deps, clock, log}) {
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
                clientSecret: env.CARRY_SHADOW_CLIENT_SECRET, timeoutMs: TIMEOUT_MS});
            return checks.checkClock(await timed(reader, clock));
        }) &&
        await run('account', async () => checks.checkAccount(await testnet.accountSummary(),
            env.CARRY_SHADOW_ACCOUNT));
    return {ok, reader, testnet};
}

async function timed(reader, clock) {
    const before = clock.now();
    const {ms} = await reader.serverTime();
    return {serverMs: ms, before, after: clock.now()};
}

async function sleepUntil(t, {clock, sleep}) {
    for (let now = clock.now(); now < t; now = clock.now()) {
        await sleep(Math.min(t - now, 60 * SECOND_MS));
    }
}

/** The decision tries for one daily point. Returns `{decision, lastRowMs}` or `{error}`. */
async function decideDay(point, {reader, testnet, clock, sleep}) {
    let error = 'no try ran';
    for (const [i, offset] of TRY_OFFSETS_MS.entries()) {
        await sleepUntil(point + offset, {clock, sleep});
        const final = i === TRY_OFFSETS_MS.length - 1;
        try {
            const c = checks.checkClock(await timed(reader, clock));
            if (!c.ok) {
                error = c.reason;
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
        }
    }
    return {error};
}

/** The daily loop of --dry-run: decides and logs, places no order. `days` bounds it (tests); default forever. */
async function dryRun({reader, testnet, writer, clock, sleep, log, days = Infinity}) {
    const now = clock.now();
    let point = shadow.decisionPoint(now);
    if (now > point + TRY_OFFSETS_MS[TRY_OFFSETS_MS.length - 1]) {
        point += DAY_MS;
    }
    for (let n = 0; n < days; n++, point += DAY_MS) {
        const r = await decideDay(point, {reader, testnet, clock, sleep});
        if (r.decision) {
            writer.append(shadow.decisionLine(r.decision, {mode: 'dry-run', atMs: clock.now(),
                lastRowMs: r.lastRowMs}));
        }
        const status = shadow.statusLine({mode: 'dry-run', pointMs: point, atMs: clock.now(),
            decision: r.decision, error: r.error});
        writer.append(status);
        log(shadow.statusText(status));
    }
}

/** Waits `ms` on the real timer. */
const realSleep = (ms) => new Promise(r => setTimeout(r, ms));

const DEFAULT_DEPS = Object.freeze({createPublicReader, createTestnetClient, createWriter: createJsonlWriter});

/** @returns {Promise<number>} the exit code: 0 ok, 1 a start check refused, 2 bad arguments or setup */
async function main({argv, env = process.env, deps = {}, clock = Date, sleep = realSleep, log = console.log,
    days} = {}) {
    const d = Object.assign({}, DEFAULT_DEPS, deps);
    let args;
    let writer;
    try {
        args = parseArgs(argv);
        if (args.mode === 'dry-run') {
            writer = d.createWriter(env.CARRY_SHADOW_LOG);
        }
    } catch (e) {
        log(`carry-shadow: ${e.message}`);
        return 2;
    }
    const s = await startChecks({env, deps: d, clock, log}).catch((e) => {
        log(`carry-shadow: a start check failed: ${e.message}`);
        return {ok: false};
    });
    if (!s.ok) {
        return 1;
    }
    if (args.mode === 'preflight') {
        log('carry-shadow: preflight passed; no order was placed and nothing was logged');
        return 0;
    }
    await dryRun({reader: s.reader, testnet: s.testnet, writer, clock, sleep, log, days});
    return 0;
}

module.exports = {main, parseArgs, startChecks, decideDay, dryRun, realSleep, TRY_OFFSETS_MS, TIMEOUT_MS};

/* istanbul ignore next */
if (require.main === module) {
    main({argv: process.argv.slice(2)}).then((code) => {
        process.exitCode = code;
    }, (e) => {
        console.error(`carry-shadow: ${e.message}`);
        process.exitCode = 2;
    });
}
