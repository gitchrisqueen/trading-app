#!/usr/bin/env node
/*
 * Runs Stryker mutation testing on one rule module, or on all of them one after another, with only that
 * module's own unit suites as the test set. See docs/eval-mutation.md.
 *
 *   npm run eval:mutation -- <module|all>        e.g. npm run eval:mutation -- sizing
 *
 * Measured by hand, never run by CI. A module's own tests must kill its mutants, so the test set is narrow.
 * Writes reports/mutation/<module>.json (gitignored).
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
    zones: ['engine.zones', 'engine.zonebreak', 'engine.boundedbars', 'engine.modules', 'engine.oddsenhancers'],
    freshness: ['engine.freshness', 'engine.modules', 'engine.barseries'],
    curve: ['engine.context', 'engine.modules'],
    trend: ['engine.context', 'engine.boundedbars', 'engine.modules'],
    matrix: ['engine.modules', 'engine.context'],
    oddsenhancers: ['engine.oddsenhancers', 'engine.modules'],
    sizing: ['engine.sizing', 'engine.modules'],
    exits: ['engine.exits', 'engine.exits.v08a'],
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
        '--reporters', 'clear-text,json',
    ];
    const env = { ...process.env, STRYKER_PARSE_ONLY: '1', MUTATION_TESTS: testsFor(name) };
    const status = spawnSync('npx', args, { cwd: ROOT, env, stdio: 'inherit' }).status;
    const report = path.join(ROOT, 'reports', 'mutation', 'mutation.json');
    if (fs.existsSync(report)) {
        fs.copyFileSync(report, path.join(ROOT, 'reports', 'mutation', `${name}.json`));
    }
    return status;
}

function main(argv) {
    const target = argv[0];
    if (target !== 'all' && !MODULES[target]) {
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
