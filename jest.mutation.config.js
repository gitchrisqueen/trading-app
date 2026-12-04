/*
 * Jest config for the mutation run only (docs/eval-mutation.md). `npm test` never reads it.
 * scripts/eval/mutation.js sets MUTATION_TESTS to the unit suites of one module; with it unset, every
 * engine and tradinglogic suite runs. No coverage collection (Stryker does its own per-test coverage
 * analysis) and no notifications.
 */
const base = require('./jest.config.js');

const only = process.env.MUTATION_TESTS;

module.exports = {
    ...base,
    collectCoverage: false,
    coverageThreshold: undefined,
    notify: false,
    verbose: false,
    testMatch: only ? only.split(',').map((file) => `**/${file}`) : [
        '**/__tests__/engine.*.unit.test.js',
        '**/__tests__/tradinglogic.*.unit.test.js',
        '**/__tests__/mutation.*.unit.test.js',
        '**/__tests__/eval.golden.unit.test.js',
        '**/__tests__/charthelper.unit.test.js',
    ],
};
