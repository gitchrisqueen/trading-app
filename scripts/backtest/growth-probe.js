/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Growth probe (issue #134): preload it into `npm run backtest` to print, every `GROWTH_PROBE_EVERY` replayed bars
 * (default 10,080, one week of 1-minute bars), the replay speed of that interval, the heap, and the bars and zones the
 * engine holds per timeframe. It reads the engine and changes nothing, so the run, its trial record and its outputs
 * are the same as without it.
 *
 *   NODE_OPTIONS="--require ./scripts/backtest/growth-probe.js" npm run backtest -- --config my-config.json
 *   GROWTH_PROBE_EVERY=43200 NODE_OPTIONS="--require ./scripts/backtest/growth-probe.js" npm run backtest -- ...
 *
 * Each line goes to stderr:
 *   [growth] bars <n> sim <date> bps <bars per second this interval> heapMB <n> held <HTF>/<ITF>/<LTF> zones <...>
 * At the end it prints the peak RSS (converted from kilobytes as Linux reports it; macOS reports bytes, so the figure
 * there is 1,024 times too large). Timings depend on the machine and its load: compare runs on one machine.
 * Run it from the repo root: it loads `src/` from the current directory. It follows the last engine whose `init` ran,
 * so a run with several engines (a portfolio run) reports one of them.
 */
'use strict';

const path = require('path');

const EVERY = Number(process.env.GROWTH_PROBE_EVERY) || 10080;
const runner = require(path.resolve('src/backtest/runner'));
const TradingLogic = require(path.resolve('src/tradinglogic'));

let engine = null;
const init = TradingLogic.prototype.init;
TradingLogic.prototype.init = function () {
    engine = this;
    return init.apply(this, arguments);
};

const runBacktest = runner.runBacktest;
runner.runBacktest = function (options) {
    const onBar = options && options.onBar;
    let last = process.hrtime.bigint();
    const wrapped = Object.assign({}, options, {
        onBar: (info) => {
            if (onBar) {
                onBar(info);
            }
            if (info.index % EVERY !== 0 || engine === null) {
                return;
            }
            const now = process.hrtime.bigint();
            const seconds = Number(now - last) / 1e9;
            last = now;
            const roles = ['HTF', 'ITF', 'LTF'];
            const held = roles.map((r) => engine.barMap.has(engine[r]) ? engine.barMap.get(engine[r]).size : 0);
            const zoneCounts = roles.map((r) => engine.baseMap.has(engine[r]) ? engine.baseMap.get(engine[r]).size : 0);
            process.stderr.write(`[growth] bars ${info.index} sim ${new Date(info.time).toISOString()} ` +
                `bps ${Math.round(EVERY / seconds)} heapMB ${Math.round(process.memoryUsage().heapUsed / 1048576)} ` +
                `held ${held.join('/')} zones ${zoneCounts.join('/')}\n`);
        }
    });
    return runBacktest(wrapped);
};

process.on('exit', () => {
    process.stderr.write(`[growth] peak RSS MB ${Math.round(process.resourceUsage().maxRSS / 1024)}\n`);
});
