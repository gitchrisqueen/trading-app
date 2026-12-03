#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Run a portfolio of backtests from one config: several legs (instrument and timeframe set), each a full run of the
 * unchanged single-run code with its own trial, plus one pooled summary. See docs/backtest-portfolio.md.
 *
 *   npm run backtest:portfolio -- --config portfolio.json [--out runs] [--run-id <portfolio id>] [--quiet]
 *       [--writer <name>] [--allow-dirty]
 *
 * Order: every leg is checked first (config, instrument, data, holdout range, clean tree, ledger), and nothing is
 * written until all pass. Then the legs run one after another in config order. A leg that fails is recorded as a
 * failed trial and the remaining legs still run; the command then exits 1 and the pooled figures are not computed.
 *
 * Backtest only: the simulated broker places no real orders and nothing talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const run = require('./run');
const portfolio = require('../../src/backtest/portfolio');

function usage() {
    return 'Usage: npm run backtest:portfolio -- --config <portfolio.json> [--out <dir>] [--run-id <portfolio id>] ' +
        '[--quiet] [--writer <name>] [--allow-dirty]';
}

function parseArgs(argv) {
    const args = {out: 'runs', quiet: false};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--config') args.config = argv[++i];
        else if (a === '--out') args.out = argv[++i];
        else if (a === '--run-id') args.runId = argv[++i];
        else if (a === '--quiet') args.quiet = true;
        else if (a === '--writer') args.writer = argv[++i];
        else if (a === '--allow-dirty') args.allowDirty = true;
        else if (a === '--help' || a === '-h') args.help = true;
        else throw new Error(`Unknown argument ${a}. ${usage()}`);
    }
    return args;
}

/** Label of a leg in messages and the summary: `leg 2 (ETH-PERPETUAL hourly)`. */
function label(index, config) {
    return `leg ${index + 1} (${config.instrument} ${portfolio.presetName(config)})`;
}

/** Re-throw `error` with the leg named first, keeping its name and code. */
function legError(text, error) {
    const wrapped = new Error(`${text}: ${error.message}`);
    wrapped.name = error.name || 'Error';
    if (error.code) wrapped.code = error.code;
    return wrapped;
}

/**
 * Check every leg, then run them in order, then write `<out>/<id>-pooled/` (summary.json, summary.md, weeks.csv).
 * `options.trial` (tests only) replaces trial settings such as the ledger folder; `options.evalDir` the holdout folder.
 * @returns {Promise<{dir: string, summary: Object, legs: Array}>}
 */
async function runPortfolio(raw, {out = 'runs', id, log = () => {}, trial: trialOverrides = {}, evalDir, writer,
    allowDirty, metricsOptions} = {}) {
    const plan = portfolio.planLegs(raw, {id});
    const n = plan.legs.length;
    const legs = plan.legs.map((leg) => {
        let config;
        try {
            config = run.normaliseConfig(leg.raw);
        } catch (error) {
            throw legError(`Leg ${leg.index + 1}`, error);
        }
        return {index: leg.index, config: config, label: label(leg.index, config),
            runId: portfolio.legRunId(plan.id, leg.index, config)};
    });
    const trialFor = (leg) => Object.assign({family: plan.family, writer: writer, allowDirty: allowDirty,
        purpose: `${plan.purpose === undefined ? '' : plan.purpose} [portfolio ${plan.id}, leg ${leg.index + 1} of ` +
            `${n}: ${leg.config.instrument} ${portfolio.presetName(leg.config)}]`.trim()}, trialOverrides);

    // 1. Check every leg before anything is written
    const pooledDir = path.join(out, portfolio.pooledRunId(plan.id));
    if (fs.existsSync(pooledDir)) throw new Error(`Run directory ${pooledDir} already exists; pick another --run-id`);
    for (const leg of legs) {
        try {
            run.checkRun(leg.config, {out, runId: leg.runId, evalDir, trial: trialFor(leg)});
        } catch (error) {
            throw legError(`Portfolio ${plan.id} refused before any run, ${leg.label}`, error);
        }
    }

    // 2. Run the legs in config order; a failed leg is recorded and the rest still run
    for (const leg of legs) {
        log(`${leg.label}: run ${leg.runId}`);
        try {
            const result = await run.runFromConfig(leg.config, {out, runId: leg.runId, evalDir, trial: trialFor(leg),
                log: (m) => log(`${leg.label}: ${m}`)});
            Object.assign(leg, {status: 'finished', trades: result.trades, manifest: result.manifest});
        } catch (error) {
            Object.assign(leg, {status: 'failed', error: `${error.name || 'Error'}: ${error.message}`});
            log(`${leg.label} failed: ${leg.error}`);
        }
    }

    // 3. The pooled summary
    const summary = portfolio.summarise({id: plan.id, metricsOptions, legs: legs.map((leg) => {
        const c = leg.config;
        const spec = c.instrumentSpec;
        return {label: leg.label, run_id: leg.runId, trial_id: leg.manifest ? leg.manifest.trial.trial_id : null,
            instrument: c.instrument, settlement_currency: spec ? spec.settlementCurrency : 'BTC',
            timeframes: c.timeframes || null, timeframe_preset: portfolio.presetName(c), from: c.from, to: c.to,
            status: leg.status, error: leg.error, ledger_sha256: leg.manifest ? leg.manifest.ledger_sha256 : null,
            trades: leg.trades || null};
    })});
    fs.mkdirSync(pooledDir, {recursive: true});
    fs.writeFileSync(path.join(pooledDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    fs.writeFileSync(path.join(pooledDir, 'summary.md'), portfolio.renderSummary(summary));
    fs.writeFileSync(path.join(pooledDir, 'weeks.csv'), portfolio.weeksCsv(summary));
    return {dir: pooledDir, summary, legs};
}

/** `overrides` (tests only): {trial, evalDir}. */
async function main(argv, overrides = {}) {
    const args = parseArgs(argv);
    if (args.help) {
        console.log(usage());
        return 0;
    }
    if (!args.config) throw new Error(usage());
    const raw = JSON.parse(fs.readFileSync(args.config, 'utf8'));
    const log = args.quiet ? () => {} : (m) => console.log(`[portfolio] ${m}`);
    const {dir, summary} = await runPortfolio(raw, {out: args.out, id: args.runId, log, writer: args.writer,
        allowDirty: args.allowDirty, trial: overrides.trial, evalDir: overrides.evalDir,
        metricsOptions: overrides.metricsOptions});
    const failed = summary.legs.filter(l => l.status !== 'finished');
    const p = summary.pooled;
    console.log(`[portfolio] Wrote ${dir}: ${summary.legs.length - failed.length} of ${summary.legs.length} legs ` +
        `finished; ` + (p.complete ? `pooled ${p.trades_with_r} trades with R, mean ${p.expectancy_r === null ? 'n/a' :
        p.expectancy_r.toFixed(3)} R` : `no pooled result (${p.reason})`));
    return failed.length ? 1 : 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error) => {
            console.error(`[portfolio] ${error.name || 'Error'}: ${error.message}`);
            process.exit(1);
        }
    );
}

module.exports = {main, parseArgs, runPortfolio, usage};
