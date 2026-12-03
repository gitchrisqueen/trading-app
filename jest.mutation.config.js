/*
 * Jest config for the mutation run only (docs/eval-mutation.md). `npm test` never reads it.
 * It runs the unit suites that reach the rule modules, with no coverage collection (Stryker does its own
 * per-test coverage analysis) and no notifications.
 */
const base = require('./jest.config.js');

module.exports = {
    ...base,
    collectCoverage: false,
    coverageThreshold: undefined,
    notify: false,
    verbose: false,
    testMatch: [
        '**/__tests__/engine.*.unit.test.js',
        '**/__tests__/tradinglogic.*.unit.test.js',
        '**/__tests__/mutation.*.unit.test.js',
        '**/__tests__/eval.golden.unit.test.js',
        '**/__tests__/charthelper.unit.test.js',
    ],
};
