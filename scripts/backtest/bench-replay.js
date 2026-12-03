#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Replay speed benchmark (issue #123). Runs the seeded synthetic replay of the replay-equivalence test through the
 * real engine and the simulated broker, and prints bars per second, wall time, peak memory and the ledger hash.
 *
 *   npm run bench:replay                    # the equivalence test's replay (seed 4, 4 replayed days)
 *   npm run bench:replay -- --days 14       # a longer replay
 *
 * Not a CI gate: timings depend on the machine. Compare runs on the same machine. The ledger hash of the default
 * run must equal the one pinned in __tests__/backtest.replay-equivalence.unit.test.js.
 */
'use strict';

const HistoricalDataConnector = require('../../src/backtest/historicalconnector');
const {runBacktest} = require('../../src/backtest/runner');
const {syntheticReplay, DEFAULTS} = require('../../__tests__/fixtures/replay-synthetic');

function parseArgs(argv) {
    const args = {days: DEFAULTS.replayDays, seed: DEFAULTS.seed};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--days') {
            args.days = Number(argv[++i]);
        } else if (argv[i] === '--seed') {
            args.seed = Number(argv[++i]);
        } else {
            throw new Error(`Unknown argument ${argv[i]}. Usage: npm run bench:replay -- [--days <n>] [--seed <n>]`);
        }
    }
    if (!(args.days > 0) || !Number.isInteger(args.seed)) {
        throw new Error('--days must be above 0 and --seed an integer');
    }
    return args;
}

async function main(argv) {
    const args = parseArgs(argv);
    const s = syntheticReplay({seed: args.seed, replayDays: args.days});
    const connector = new HistoricalDataConnector({instrument: s.instrument,
        timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom, store: s.store});
    // The engine reports unprotected positions on the console on every poll; keep the output to the result
    const quiet = () => {};
    const saved = {log: console.log, error: console.error, warn: console.warn};
    console.log = console.error = console.warn = quiet;
    let result;
    const start = process.hrtime.bigint();
    try {
        result = await runBacktest({connector: connector, timeframes: s.timeframes});
    } finally {
        Object.assign(console, saved);
    }
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    const peakMB = process.resourceUsage().maxRSS / 1024;
    const engine = result.engine;
    const held = ['HTF', 'ITF', 'LTF'].map((r) => `${r} ${engine.barMap.get(engine[r]).size}`).join(', ');
    console.log([
        `synthetic replay: seed ${args.seed}, ${args.days} days, timeframes HTF ${s.timeframes.HTF} / ITF ` +
        `${s.timeframes.ITF} / LTF ${s.timeframes.LTF}`,
        `bars replayed:    ${result.barsReplayed}`,
        `wall time:        ${seconds.toFixed(2)} s`,
        `bars per second:  ${Math.round(result.barsReplayed / seconds)}`,
        `peak RSS:         ${peakMB.toFixed(0)} MB`,
        `bars held:        ${held}`,
        `ledger entries:   ${result.ledger.length}`,
        `ledger hash:      ${result.ledgerHash}`,
    ].join('\n'));
    return result;
}

if (require.main === module) {
    main(process.argv.slice(2)).catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}

module.exports = {main, parseArgs};
