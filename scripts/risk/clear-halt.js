#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Show or clear a risk-limit halt (task T24, docs/risk-limits.md). Run it with the bot stopped.
 *
 *   node scripts/risk/clear-halt.js --state /abs/path/risk-state.json                  show the state
 *   node scripts/risk/clear-halt.js --state /abs/path/risk-state.json --clear \
 *       --by "<your name>" --confirm "<the halted limit>" [--reset-high-water]         clear the halt
 *
 * Clearing needs three things typed out: --clear, who clears it (--by), and the exact name of the limit that
 * halted (--confirm), which the "show" output prints. The halt record is kept as `lastHalt`. The high-water mark
 * stays unless --reset-high-water is given; without it a drawdown halt trips again on the next equity reading.
 * The kill switch is separate: remove its file or unset its variable first, or the engine halts again at once.
 * Exit code 0 on success, 1 on any refusal.
 */
'use strict';

const fs = require('fs');
const riskLimits = require('../../src/engine/risklimits');

function parseArgs(argv) {
    const out = {clear: false, resetHighWater: false};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--clear') {
            out.clear = true;
        } else if (a === '--reset-high-water') {
            out.resetHighWater = true;
        } else if (['--state', '--by', '--confirm'].includes(a)) {
            out[a.slice(2)] = argv[++i];
        } else {
            throw new Error(`unknown argument ${a}`);
        }
    }
    return out;
}

/**
 * @param {Array<string>} argv
 * @param {{fs: Object, now: function(): number, print: function(string): void}} io
 * @returns {number} exit code
 */
function main(argv, io = {}) {
    const fsys = io.fs || fs;
    const now = io.now || (() => Date.now());
    const print = io.print || ((line) => console.log(line));
    let args;
    try {
        args = parseArgs(argv);
        if (!args.state) {
            throw new Error('give the state file: --state /abs/path/risk-state.json');
        }
        const store = riskLimits.fileStore(args.state, {fs: fsys, repoRoot: io.repoRoot});
        const state = store.load();
        if (state === null) {
            throw new Error(`no state file at ${store.path}`);
        }
        const valid = riskLimits.validateState(state);
        if (!args.clear) {
            print(JSON.stringify(valid, null, 2));
            print(valid.halt ? `HALTED by ${valid.halt.limit}. To clear: --clear --by "<name>" --confirm ` +
                `"${valid.halt.limit}"` : 'Not halted.');
            return 0;
        }
        if (!valid.halt) {
            throw new Error('the state is not halted: nothing to clear');
        }
        if (args.confirm !== valid.halt.limit) {
            throw new Error(`--confirm must name the halted limit exactly ("${valid.halt.limit}")`);
        }
        const cleared = riskLimits.clearHalt(valid, {by: args.by, now: now(),
            resetHighWater: args.resetHighWater});
        // Refuses while a running engine holds the state file's lock: stop the bot first
        const locked = riskLimits.fileStore(args.state, {fs: fsys, repoRoot: io.repoRoot, lock: true,
            isAlive: io.isAlive});
        try {
            locked.save(cleared);
        } finally {
            locked.release();
        }
        print(`Halt by ${valid.halt.limit} cleared by ${cleared.clearedBy}` +
            (args.resetHighWater ? '; high-water mark reset to the next equity reading' : '') +
            (valid.halt.limit === 'clock-skew' ? '; the trading day and its start equity reset to the next equity' +
                ' reading' : '') + '.');
        return 0;
    } catch (e) {
        print(`Refused: ${e.message}`);
        return 1;
    }
}

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}

module.exports = {main, parseArgs};
