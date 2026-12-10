/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// For a detailed explanation regarding each configuration property, visit:
// https://jestjs.io/docs/en/configuration.html

//'use strict';

module.exports = {
    // All imported modules in your tests should be mocked automatically
    // automock: false,

    // Stop running tests after `n` failures
    // bail: 0,

    // The directory where Jest should store its cached dependency information
    // cacheDirectory: "/private/var/folders/50/y325ywm109b2d0zjfzl19bn00000gn/T/jest_dx",

    // Automatically clear mock calls and instances between every test
    clearMocks: true,

    // Indicates whether the coverage information should be collected while executing the test
    collectCoverage: true,

    // An array of glob patterns indicating a set of files for which coverage information should be collected
    collectCoverageFrom: [
        "**/src/*.{js,jsx}",
        "**/src/metrics/**/*.{js,jsx}",
        "**/src/backtest/*.js",
        "**/src/backtest/holdout.js",
        "**/src/backtest/simbroker.js",
        "**/src/engine/*.js",
        "**/src/forward/*.js",
        "**/src/strategies/*.js",
        "**/scripts/forward/*.js",
        "**/src/testnet/*.js",
        "**/scripts/testnet/*.js",
        "**/src/dashboard/*.js",
        "**/scripts/dashboard/*.js",
        "**/site/app.js",
        "!**/node_modules/**",
        "!**/lib/**",
        "!**/.stryker-tmp/**",
        "!**/vendor/**",
        "!**/src/*old*",
        "!**/src/*copy*",
        "!**/src/app.js",
        "!**/src/i*.js",
        "!**/src/tradingview/datafeeds/*",
        "!**/src/tradingview/charting_library/*",
    ],

    // The directory where Jest should output its coverage files
    coverageDirectory: "./coverage",

    // An array of regexp pattern strings used to skip coverage collection
    coveragePathIgnorePatterns: [
        "/node_modules/",
        // Git worktrees nested under this checkout (issue #150). Anchored: see modulePathIgnorePatterns.
        "<rootDir>/.claude/"
    ],

    // A list of reporter names that Jest uses when writing coverage reports
    coverageReporters: [
        "json",
        "text",
        //"lcov",
        "clover"
    ],

    // An object that configures minimum threshold enforcement for coverage results
    // Per-file floors set just under measured coverage so regressions fail CI. No global
    // threshold: Jest drops files matched below from it, and the remaining files have few tests.
    // Add a global floor as tests land.
    coverageThreshold: {
        // Test dashboard page logic (issue #532): measured 98.52 / 94.41 / 98.24 / 98.63; with the checklist fold,
        // 98.71 / 95.13 / 98.46 / 98.83. The uncovered lines 15-16 are the browser-only start-up.
        "**/site/app.js": {
            "statements": 98,
            "branches": 95,
            "functions": 98,
            "lines": 98
        },
        // Chart rate-limit store: measured 100 / 100 / 100 / 100.
        "**/src/rate-limit-store.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // TRUST_PROXY_HOPS parser: measured 100 / 100 / 100 / 100.
        "**/src/trust-proxy.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Characterisation suite (issue #52, docs/testing.md) plus the T10 event-queue tests (issue #55).
        // T17 moved the rule and order code into src/engine/ and added delegate tests.
        // Measured 95.27 / 91.3 / 95.83 / 95.17.
        "**/src/tradinglogic.js": {
            "statements": 95,
            "branches": 91,
            "functions": 95,
            "lines": 95
        },
        // forward/publicreader: the carry paper test's public data reader (#343)
        "**/src/forward/publicreader.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // Engine modules split out of src/tradinglogic.js (T17, issue #62). Floors just under measured
        // (statements / branches / functions / lines).
        // candles: measured 100 / 100 / 100 / 100
        "**/src/engine/candles.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // zones: measured 100 / 96 / 100 / 100
        "**/src/engine/zones.js": {
            "statements": 99,
            "branches": 95,
            "functions": 99,
            "lines": 99
        },
        // zonefeatures (V10a, issue #238): measured 100 / 100 / 100 / 100
        "**/src/engine/zonefeatures.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // zonebreak (V03, issue #98): measured 100 / 100 / 100 / 100
        "**/src/engine/zonebreak.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // freshness: measured 100 / 91.93 / 100 / 100 (T20; the uncovered branches are default-argument values)
        "**/src/engine/freshness.js": {
            "statements": 99,
            "branches": 91,
            "functions": 99,
            "lines": 99
        },
        // curve: measured 100 / 100 / 100 / 100
        "**/src/engine/curve.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // trend: measured 100 / 100 / 100 / 100
        "**/src/engine/trend.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // oddsenhancers: measured 100 / 100 / 100 / 100 (T21)
        "**/src/engine/oddsenhancers.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // otascore (#421): measured 100 / 98.36 / 100 / 100
        "**/src/engine/otascore.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // otazones: measured 100 / 100 / 100 / 100 (T28d)
        "**/src/engine/otazones.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // matrix: measured 100 / 100 / 100 / 100
        "**/src/engine/matrix.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // tradeplan: measured 100 / 100 / 100 / 100
        "**/src/engine/tradeplan.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // sizing: measured 100 / 100 / 100 / 100
        "**/src/engine/sizing.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // market (T25): measured 100 / 100 / 100 / 100
        "**/src/engine/market.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // metalabel (V07, issue #102): measured 100 / 100 / 100 / 100
        "**/src/engine/metalabel.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // minriskcost (V13, issue #180): measured 100 / 100 / 100 / 100
        "**/src/engine/minriskcost.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // params: measured 100 / 100 / 100 / 100
        "**/src/engine/params.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // exits (T23): measured 100 / 95.75 / 100 / 100; V08a (issue #103): 100 / 96.51 / 100 / 100;
        // V08b (issue #148): 100 / 96.99 / 100 / 100
        "**/src/engine/exits.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        // fundingfilter (V04, issue #99): measured 100 / 100 / 100 / 100
        "**/src/engine/fundingfilter.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // barseries (issue #123): measured 100 / 100 / 100 / 100
        "**/src/engine/barseries.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // slowtrend (V02, issue #97): measured 100 / 100 / 100 / 100
        "**/src/engine/slowtrend.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // strategyengine: measured 97.89 / 90.99 / 100 / 97.82 (T21, merged with T23)
        "**/src/engine/strategyengine.js": {
            "statements": 97,
            "branches": 90,
            "functions": 99,
            "lines": 97
        },
        // risklimits, livegate (T24, issue #69): measured 99.62 / 97.95 / 100 / 99.61 and 100 / 100 / 100 / 100
        "**/src/engine/risklimits.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // risksizing (V09, issue #104): measured 100 / 100 / 100 / 100
        "**/src/engine/risksizing.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/engine/livegate.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // trademanager: measured 92.06 / 89.79 / 85.29 / 92.27 (issue #121 added the repeat and fill-path tests);
        // V08a (issue #103): 94.92 / 91.66 / 87.95 / 95.11; with T24 merged: 95.77 / 92.35 / 89.36 / 95.94;
        // V08b (issue #148), with #193 merged: 96.88 / 93.32 / 91.07 / 96.93
        "**/src/engine/trademanager.js": {
            "statements": 96,
            "branches": 93,
            "functions": 91,
            "lines": 96
        },
        "**/src/utils.js": {
            "statements": 90,
            "branches": 70,
            "functions": 95,
            "lines": 90
        },
        "**/src/charthelper.js": {
            "statements": 95,
            "branches": 95,
            "functions": 95,
            "lines": 95
        },
        "**/src/metrics/prmetrics.js": {
            "statements": 98,
            "branches": 95,
            "functions": 98,
            "lines": 98
        },
        "**/src/backtest/aggregator.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/barstore.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // CME futures read guard (issues #423, #443): measured 100 / 100 / 100 / 100.
        "**/src/backtest/futuresguard.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // The private records store (issue #572): floors just under the measured values in the PR.
        "**/src/backtest/recordsstore.js": {
            "statements": 99,
            "branches": 95,
            "functions": 99,
            "lines": 99
        },
        // The backup of the private records store (issue #580): measured 99.17 / 96.36 / 100 / 100.
        "**/src/backtest/recordsbackup.js": {
            "statements": 98,
            "branches": 92,
            "functions": 100,
            "lines": 99
        },
        // Futures holdout command (issue #441): measured 98.63 / 92.35 / 96.22 / 98.82.
        "**/src/backtest/futuresholdout.js": {
            "statements": 98,
            "branches": 92,
            "functions": 96,
            "lines": 98
        },
        // CME futures converter (issues #423, #483): measured 100 / 98.98 / 100 / 100.
        "**/src/backtest/futuresdata.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // Synthetic CME futures set (issue #570): measured 99.49 / 93 / 100 / 100.
        "**/src/backtest/syntheticfutures.js": {
            "statements": 99,
            "branches": 92,
            "functions": 100,
            "lines": 99
        },
        // CME symbology cross-check (issue #484): measured 100 / 96 / 100 / 100.
        "**/src/backtest/futuressymbology.js": {
            "statements": 99,
            "branches": 94,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/holdout.js": {
            "statements": 98,
            "branches": 94,
            "functions": 100,
            "lines": 98
        },
        // Order-event log (issues #313, #406): measured 100 / 98.43 / 100 / 100 on 2026-12-08.
        "**/src/orderlog.js": {
            "statements": 99,
            "branches": 98,
            "functions": 99,
            "lines": 99
        },
        "**/src/deribit.js": {
            "statements": 61,
            "branches": 66,
            "functions": 52,
            "lines": 61
        },
        "**/src/backtest/simbroker.js": {
            "statements": 98,
            "branches": 95,
            "functions": 99,
            "lines": 98
        },
        // Historical connector and run loop (issue #57)
        "**/src/backtest/historicalconnector.js": {
            "statements": 99,
            "branches": 88,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/runner.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        // Trade log, metrics and report (issue #58). Measured (statements / branches / functions / lines):
        // tradelog 99.54 / 96.69 / 96.77 / 100, metrics 100 / 97.41 / 100 / 100, report 100 / 89.55 / 100 / 100
        // locally (report branches are 90.29 in CI). V08a (issue #103): tradelog 99.55 / 97.19 / 96.77 / 100.
        // V08b (issue #148): tradelog 100 / 97.23 / 100 / 100.
        "**/src/backtest/tradelog.js": {
            "statements": 99,
            "branches": 97,
            "functions": 96,
            "lines": 99
        },
        "**/src/backtest/metrics.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // Portfolio runner (issue #96). Floors just under measured.
        "**/src/backtest/portfolio.js": {
            "statements": 99,
            "branches": 88,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/report.js": {
            "statements": 99,
            "branches": 89,
            "functions": 99,
            "lines": 99
        },
        // Dashboard exporter (issue #531). Floors just under measured in CI 2026-12-08 (statements / branches /
        // functions / lines): build 100 / 98.85 / 100 / 100, leak 100 / 96.55 / 100 / 100, schema 100 / 97.67 / 100 /
        // 100, t28titles 100 / 100 / 100 / 100, export 100 / 90.24 / 100 / 100 (the uncovered branches are the
        // default `log` and two `||` fallbacks).
        "**/src/dashboard/build.js": {
            "statements": 99,
            "branches": 98,
            "functions": 99,
            "lines": 99
        },
        "**/src/dashboard/leak.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        "**/src/dashboard/t28titles.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/dashboard/schema.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        "**/scripts/dashboard/export.js": {
            "statements": 99,
            "branches": 89,
            "functions": 99,
            "lines": 99
        },
        // T28 verdict constant (dashboard follow-up to #533): measured 100 / 100 / 100 / 100 locally on 2026-12-10.
        "**/src/dashboard/t28verdict.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // #418 step-label check (dashboard follow-up): measured 100 / 100 / 100 / 100 locally on 2026-12-08.
        "**/scripts/dashboard/t28-labels-check.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Carry paper test liveness watcher (issue #340, journal archive #376). Floors just under measured 2026-12-05
        // (99.54 / 94.87 / 96.29 / 99.75); the uncovered code is the default parameters in the runOnce() signature.
        "**/scripts/forward/carry-watch.js": {
            "statements": 99,
            "branches": 94,
            "functions": 96,
            "lines": 99
        },
        // Carry paper runner (issue #338): the skeleton and the daily loop on the real reader, ledger and paper-account
        // module. Floors just under measured 2026-12-05 (carry-paper.js 99.31 / 95.78 / 94.44 / 99.3, checks
        // 100 / 96.61 / 100 / 100, loop 99.14 / 95.54 / 97.56 / 99.1, modules 100).
        "**/scripts/forward/carry-paper.js": {
            "statements": 99,
            "branches": 95,
            "functions": 94,
            "lines": 99
        },
        "**/scripts/forward/carry-paper-checks.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        // Carry shadow parts 1 and 2 (issues #405, #406): decision core, start checks, test-network client, script.
        // Measured in CI 2026-12-08: 100 / 100 / 100 / 100 for src/testnet; the script 100 / 93.12 / 100 / 100 (its
        // uncovered branches are default arguments and the `?:` of messages).
        "**/src/testnet/*.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/scripts/testnet/carry-shadow.js": {
            "statements": 99,
            "branches": 92,
            "functions": 99,
            "lines": 99
        },
        "**/scripts/forward/carry-paper-core.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/scripts/forward/carry-paper-interfaces.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Carry paper runner's risk limits, kill switch and stop (issue #339). Measured 2026-12-05: 99.43 / 97.9 /
        // 96.66 / 100.
        "**/scripts/forward/carry-paper-limits.js": {
            "statements": 99,
            "branches": 96,
            "functions": 96,
            "lines": 99
        },
        "**/scripts/forward/carry-paper-loop.js": {
            "statements": 99,
            "branches": 95,
            "functions": 97,
            "lines": 99
        },
        "**/scripts/forward/carry-paper-modules.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Carry paper test evaluation (issue #346, part 1 of 2). Floors just under measured 2026-12-05
        // (statements / branches / functions / lines). evaluate: 99.47 / 95.43 / 100 / 99.36. carry-evaluate:
        // 97.03 / 88.33 / 90.47 / 96.94; the uncovered code is the command's own `require.main` start.
        "**/src/forward/evaluate.js": {
            "statements": 99,
            "branches": 94,
            "functions": 99,
            "lines": 99
        },
        "**/scripts/forward/carry-evaluate.js": {
            "statements": 96,
            "branches": 87,
            "functions": 89,
            "lines": 96
        },
        // Carry paper test reproduction check (issue #346, part 2 of 2). Floors just under measured 2026-12-05
        // (statements / branches / functions / lines). reproduce: 100 / 100 / 100 / 100. carry-reproduce:
        // 100 / 68.42 / 100 / 100; the unmeasured branches are the default values of the `options` argument and
        // the else-arms of three ternaries (no bars, a ledger sha that differs, a data sha that differs).
        "**/src/forward/reproduce.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/scripts/forward/carry-reproduce.js": {
            "statements": 99,
            "branches": 60,
            "functions": 99,
            "lines": 99
        },
        // Funding-carry benchmark (issue #101). Measured 100 / 100 / 100 / 100 (statements / branches / functions /
        // lines).
        "**/src/strategies/carry.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Time-series momentum benchmark, risk-based metrics and funding history (issue #100). Floors just under
        // measured (statements / branches / functions / lines).
        "**/src/strategies/tsmom.js": {
            "statements": 99,
            "branches": 98,
            "functions": 94,
            "lines": 99
        },
        "**/src/backtest/riskmetrics.js": {
            "statements": 99,
            "branches": 95,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/jsonarray.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/fundinghistory.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // CSV cell guard shared by the backtest CSV writers (issue #227). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/csvcell.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Trial ledger (issue #82, amend records and local paths #147). Measured locally with the three trial test
        // files and the path tests: 96.34 / 90.03 / 100 / 98.86 (a local run and the CI run differ slightly).
        "**/src/backtest/trials.js": {
            "statements": 95,
            "branches": 88,
            "functions": 99,
            "lines": 98
        },
        // Variant comparison report (issue #106). Measured 99.4 / 96.89 / 100 / 100 with its test file.
        "**/src/backtest/variantcompare.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        // Local path finder for the trial ledger (issue #147). Measured locally: 100 / 100 / 100 / 100.
        "**/src/backtest/localpaths.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Baselines (issues #59 and #146). Measured locally (statements / branches / functions / lines):
        // 100 / 97.5 / 100 / 100.
        "**/src/backtest/baselines.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        // Profit score (issue #84). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/score.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // Overfitting statistics (issue #85). Measured 100 / 99.62 / 100 / 100.
        "**/src/backtest/overfitting.js": {
            "statements": 99,
            "branches": 98,
            "functions": 99,
            "lines": 99
        },
        // Leaderboard and score cards (issue #86). Measured locally with the three leaderboard test files:
        // leaderboard 100 / 100 / 100 / 100, scorecard 100 / 100 / 100 / 100.
        "**/src/backtest/leaderboard.js": {
            "statements": 99,
            "branches": 98,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/scorecard.js": {
            "statements": 99,
            "branches": 98,
            "functions": 99,
            "lines": 99
        },
        // The doubled-cost re-run's config, checks and output file, and the stitched walk-forward score (issue #173).
        // Jest measured 100 for each with the eval.stitchedscore, eval.leaderboard, eval.scorecard and eval.score
        // tests; the floors sit just under that
        // (Codecov's clover report counts a line holding a branch as partial and shows lower patch percentages).
        "**/src/backtest/costs2x.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/stitchedscore.js": {
            "statements": 99,
            "branches": 98,
            "functions": 99,
            "lines": 99
        },
        // B2 walk-forward training matrix (issue #195). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/walkforward-pbo.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Walk-forward trials in the ledger (issue #85). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/walkforward-trials.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Risk-based bar of the go/no-go (issue #194). Measured 100 / 100 / 100 / 100 (riskbar.js) and
        // 99.62 / 99.48 / 100 / 100 (riskbar-read.js).
        "**/src/backtest/riskbar.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // The go/no-go holdout command (issue #196). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/gonogo.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/riskbar-read.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // The futures scoring (issue #440). Measured 99.34 / 94.24 / 100 / 100.
        "**/src/backtest/futuresscore.js": {
            "statements": 99,
            "branches": 93,
            "functions": 99,
            "lines": 99
        },
        // Measured 100 / 97.77 / 100 / 100.
        "**/src/backtest/instruments.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // Dated futures rules (issue #408). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/datedfutures.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // CME sessions, calendar, contract facts and roll schedule (issue #424, part 424a).
        // Measured 100 / 100 / 100 / 100 (sessions, contracts), 98.93 / 98 / 100 / 100 (calendar) and
        // 100 / 98.18 / 100 / 100 (rolls).
        "**/src/backtest/cmesessions.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/cmecontracts.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/cmecalendar.js": {
            "statements": 97,
            "branches": 95,
            "functions": 99,
            "lines": 99
        },
        // Calendar and specification check against real data (issue #435). Measured 100 / 98.55 / 100 / 100.
        "**/src/backtest/cmecalendarcheck.js": {
            "statements": 99,
            "branches": 97,
            "functions": 99,
            "lines": 99
        },
        // Roll anchor check against definitions and last bar dates (issue #499). Measured 99.3 / 100 / 96.9 / 100.
        "**/src/backtest/cmerollcheck.js": {
            "statements": 99,
            "branches": 99,
            "functions": 96,
            "lines": 99
        },
        // Roll-gap report of the CME continuous series (issue #539). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/cmerollgap.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        // Roll gap against final settlement spread (issue #547). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/cmerollsettle.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/cmesettleref.js": {
            "statements": 99,
            "branches": 99,
            "functions": 99,
            "lines": 99
        },
        "**/src/backtest/cmerolls.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        // CME continuous series, held-contract fills and roll costs (issue #424, part 424b).
        // Measured 100 / 98.5 / 100 / 100.
        "**/src/backtest/cmecontinuous.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        // Opening-gap and first-hour setups (issue #424, part 424c). Measured 100 / 98.83 / 100 / 100.
        "**/src/backtest/cmesetups.js": {
            "statements": 99,
            "branches": 96,
            "functions": 99,
            "lines": 99
        },
        // Instrument-agnostic back-adjustment (issue #409). Measured 98.33 / 97.56 / 100 / 100.
        "**/src/backtest/backadjust.js": {
            "statements": 97,
            "branches": 95,
            "functions": 99,
            "lines": 99
        },
        // Dated-contract history, Deribit side (issue #409). Measured 100 / 95.65 / 100 / 100.
        "**/src/backtest/dateddata.js": {
            "statements": 99,
            "branches": 90,
            "functions": 99,
            "lines": 99
        },
        // Dated-futures replay: the connector, the broker and the series cut to ticks (issue #410).
        // Measured 100 / 89.88 / 100 / 100 (both of its test files).
        "**/src/backtest/datedrun.js": {
            "statements": 99,
            "branches": 88,
            "functions": 99,
            "lines": 99
        },
        // Trade-date daily points of a futures run (issue #465). Measured 100 / 100 / 100 / 100.
        "**/src/backtest/futuresdaily.js": {
            "statements": 100,
            "branches": 100,
            "functions": 100,
            "lines": 100
        },
        // CME futures run (issue #458). Measured 97.39 / 85.71 / 100 / 100 (its two test files).
        "**/src/backtest/futuresrun.js": {
            "statements": 97,
            "branches": 85,
            "functions": 99,
            "lines": 99
        },
        // Walk-forward (issue #60). Measured 99.37 / 93.07 / 100 / 100.
        "**/src/backtest/walkforward.js": {
            "statements": 99,
            "branches": 92,
            "functions": 99,
            "lines": 99
        },
    },

    // A path to a custom dependency extractor
    // dependencyExtractor: undefined,

    // Make calling deprecated APIs throw helpful error messages
     errorOnDeprecated: true,

    // Force coverage collection from ignored files using an array of glob patterns
    // forceCoverageMatch: [],

    // A path to a module which exports an async function that is triggered once before all test suites
    // globalSetup: undefined,

    // A path to a module which exports an async function that is triggered once after all test suites
    // globalTeardown: undefined,

    // A set of global variables that need to be available in all test environments
    // globals: {},

    // The maximum amount of workers used to run your tests. Can be specified as % or a number. E.g. maxWorkers: 10% will use 10% of your CPU amount + 1 as the maximum worker number. maxWorkers: 2 will use a maximum of 2 workers.
    // maxWorkers: "50%",

    // An array of directory names to be searched recursively up from the requiring module's location
    // moduleDirectories: [
    //   "node_modules"
    // ],

    // An array of file extensions your modules use
    // moduleFileExtensions: [
    //   "js",
    //   "json",
    //   "jsx",
    //   "ts",
    //   "tsx",
    //   "node"
    // ],

    // A map from regular expressions to module names or to arrays of module names that allow to stub out resources with a single module
    // moduleNameMapper: {},

    // An array of regexp pattern strings, matched against all module paths before considered 'visible' to the module loader
    // Git worktrees nested under this checkout (agent worktrees live in .claude/worktrees/) hold full copies of the
    // repo. Hide them from the module map so their tests, coverage files and duplicate modules are not seen
    // (issue #150). Anchored to <rootDir>: a pattern like "/.claude/" would also match this checkout's own files
    // when the checkout is itself a worktree below .claude/worktrees/.
    // The mutation tool's sandbox copy (.stryker-tmp, npm run eval:mutation) is hidden the same way.
    modulePathIgnorePatterns: ["<rootDir>/.claude/", "<rootDir>/.stryker-tmp/"],

    // Activates notifications for test results
    notify: true,

    // An enum that specifies notification mode. Requires { notify: true }
    notifyMode: "failure-change",

    // A preset that is used as a base for Jest's configuration
    // preset: undefined,

    // Run tests from one or more projects
    // projects: undefined,

    // Use this configuration option to add custom reporters to Jest
    // reporters: undefined,

    // Automatically reset mock state between every test
    // resetMocks: false,

    // Reset the module registry before running each individual test
    // resetModules: false,

    // A path to a custom resolver
    // resolver: undefined,

    // Automatically restore mock state between every test
    // restoreMocks: false,

    // The root directory that Jest should scan for tests and modules within
    // rootDir: "./",

    // A list of paths to directories that Jest should use to search for files in
    // roots: [
    //   "<rootDir>"
    // ],

    // Allows you to use a custom runner instead of Jest's default test runner
    // runner: "jest-runner",

    // The paths to modules that run some code to configure or set up the testing environment before each test
    // setupFiles: [],

    // A list of paths to modules that run some code to configure or set up the testing framework before each test
    setupFilesAfterEnv: [
        "<rootDir>/setupTests.js"
    ],

    // A list of paths to snapshot serializer modules Jest should use for snapshot testing
    // snapshotSerializers: [],

    // The test environment that will be used for testing
    testEnvironment: "node",

    // Options that will be passed to the testEnvironment
    // testEnvironmentOptions: {},

    // Adds a location field to test results
    // testLocationInResults: false,

    // Only *.test.js files are tests; __tests__/chartsetup.js is a shared helper.
    testMatch: ["**/__tests__/**/*.test.js"],

    // An array of regexp pattern strings that are matched against all test paths, matched tests are skipped
    // "/node_modules/" is Jest's default and is kept. "<rootDir>/.claude/" skips nested worktrees (issue #150).
    testPathIgnorePatterns: [
        "/node_modules/",
        "<rootDir>/.claude/",
        "<rootDir>/.stryker-tmp/"
    ],

    // The regexp pattern or array of patterns that Jest uses to detect test files
    // testRegex: [],

    // This option allows the use of a custom results processor
    // testResultsProcessor: undefined,

    // This option allows use of a custom test runner
    // testRunner: "jasmine2",

    // This option sets the URL for the jsdom environment. It is reflected in properties such as location.href
    // testURL: "http://localhost",

    // Setting this value to "fake" allows the use of fake timers for functions such as "setTimeout"
    // timers: "real",

    // A map from regular expressions to paths to transformers
    // transform: undefined,
    // Use babel-jest for transforming JavaScript files
    transform: {
     "^.+\\.(js|jsx)$": "babel-jest"
  },

    // An array of regexp pattern strings that are matched against all source file paths, matched files will skip transformation
    // transformIgnorePatterns: [
    //   "/node_modules/"
    // ],

    // An array of regexp pattern strings that are matched against all modules before the module loader will automatically return a mock for them
    // unmockedModulePathPatterns: undefined,

    // Indicates whether each individual test should be reported during the run
    verbose: true,

    // An array of regexp patterns that are matched against all source file paths before re-running tests in watch mode
    // watchPathIgnorePatterns: [],

    // Whether to use watchman for file crawling
    // watchman: true,
};
