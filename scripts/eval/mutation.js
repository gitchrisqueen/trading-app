#!/usr/bin/env node
/*
 * Runs Stryker mutation testing on one rule module, or on all of them one after another, with only that
 * module's own unit suites as the test set. See docs/eval-mutation.md.
 *
 *   npm run eval:mutation -- <module|all>        e.g. npm run eval:mutation -- sizing
 *
 * Measured by hand, never run by CI. The test set is narrow: the module's own suites plus the direct consumers
 * that reach it, so a score credits those suites too. Writes reports/mutation/<module>.json and index.html
 * (gitignored). Exit codes: 0 all modules at 70% or more, 1 a module is under 70% or its run crashed (a crash
 * prints "no report written" and leaves no <module>.json), 2 usage.
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const MAX_LOAD = 12;

// module -> unit suites that reach it (its own tests and the direct consumers that exercise it)
const MODULES = {
    candles: ['engine.modules', 'engine.exits', 'engine.oddsenhancers', 'engine.context'],
    zones: ['engine.zones', 'engine.zones.edges', 'engine.zonebreak', 'engine.modules', 'engine.oddsenhancers'],
    freshness: ['engine.freshness', 'engine.modules', 'engine.barseries'],
    curve: ['engine.context', 'engine.modules', 'engine.curve'],
    trend: ['engine.context', 'engine.modules', 'engine.trend'],
    matrix: ['engine.modules', 'engine.context'],
    oddsenhancers: ['engine.oddsenhancers', 'engine.modules'],
    sizing: ['engine.sizing', 'engine.modules'],
    exits: ['engine.exits', 'engine.exits.v08a', 'engine.exits.v08b'],
    tradeplan: ['engine.modules', 'engine.zones', 'engine.zonebreak', 'engine.trademanager.zonepair'],
};

/** Test file paths for a module, as the jest.mutation.config.js MUTATION_TESTS value. */
function testsFor(name) {
    return MODULES[name].map((suite) => `__tests__/${suite}.unit.test.js`).join(',');
}

function waitForLoad() {
    while (os.loadavg()[0] > MAX_LOAD) {
        console.log(`load ${os.loadavg()[0].toFixed(1)} is above ${MAX_LOAD}, waiting 30 s`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    }
}

function run(name) {
    waitForLoad();
    console.log(`== ${name}: ${testsFor(name)}`);
    const args = [
        'stryker', 'run',
        '--mutate', `src/engine/${name}.js`,
        '--reporters', 'clear-text,json,html',
    ];
    const env = { ...process.env, STRYKER_PARSE_ONLY: '1', MUTATION_TESTS: testsFor(name) };
    const report = path.join(ROOT, 'reports', 'mutation', 'mutation.json');
    // A crash before Stryker writes a report must not leave the previous module's report to be copied.
    fs.rmSync(report, { force: true });
    fs.rmSync(path.join(ROOT, 'reports', 'mutation', `${name}.json`), { force: true });
    const status = spawnSync('npx', args, { cwd: ROOT, env, stdio: 'inherit' }).status;
    if (!fs.existsSync(report)) {
        console.error(`== ${name}: no report written, the run crashed (exit ${status})`);
        return status || 1;
    }
    fs.copyFileSync(report, path.join(ROOT, 'reports', 'mutation', `${name}.json`));
    return status;
}

function main(argv) {
    const target = argv[0];
    if (target !== 'all' && !Object.hasOwn(MODULES, target)) {
        console.error(`usage: eval:mutation -- <${Object.keys(MODULES).join('|')}|all>`);
        return 2;
    }
    const names = target === 'all' ? Object.keys(MODULES) : [target];
    let failed = 0;
    for (const name of names) {
        if (run(name) !== 0) {
            failed += 1; // non-zero also means the score is under the break threshold
        }
    }
    return failed === 0 ? 0 : 1;
}

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}

module.exports = { MODULES, testsFor };
