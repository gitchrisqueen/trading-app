#!/usr/bin/env node
/*
 * Write a score card for the leaderboard (docs/eval-leaderboard.md, "Score cards"):
 *
 *   npm run eval:card -- runs/<run id>                    # a scored run (score.json from npm run eval:score)
 *   npm run eval:card -- --walkforward walkforward/<id>   # a complete walk-forward, from its test runs
 *   options: --config <12 hex> (which walk-forward, when two share an id), --replace, --cards <folder>
 *
 * The card goes to eval/cards/. Commit it with the trial files and the regenerated leaderboard.
 */
'use strict';

const path = require('path');
const sc = require('../../src/backtest/scorecard');

const USAGE = 'Usage: npm run eval:card -- <run folder> | --walkforward <walk-forward folder> [--config <12 hex>] ' +
    '[--replace] [--cards <folder>]';

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--walkforward') args.walkforward = argv[++i];
        else if (a === '--config') args.config12 = argv[++i];
        else if (a === '--cards') args.cards = argv[++i];
        else if (a === '--trials') args.trials = argv[++i];
        else if (a === '--replace') args.replace = true;
        else if (!a.startsWith('--') && args.run === undefined) args.run = a;
        else throw new Error(`Unexpected argument: ${a}. ${USAGE}`);
    }
    if ((args.run === undefined) === (args.walkforward === undefined)) {
        throw new Error(`Give one run folder or one --walkforward folder. ${USAGE}`);
    }
    if (args.config12 !== undefined && !/^[0-9a-f]{12}$/.test(String(args.config12))) {
        throw new Error(`--config takes the first 12 hex digits of the config hash. ${USAGE}`);
    }
    return args;
}

function run(argv, out = console.log, options = {}) {
    const args = parseArgs(argv);
    const read = {trialsDir: args.trials, config12: args.config12, loadTrades: options.loadTrades};
    const card = args.run !== undefined ? sc.readRunCard(args.run, read) :
        sc.readWalkForwardCard(args.walkforward, read);
    const cardsDir = args.cards || path.resolve(__dirname, '..', '..', 'eval', 'cards');
    const result = sc.writeCard(cardsDir, card, {replace: args.replace});
    out(`${result.written ? 'Wrote' : 'Unchanged:'} eval/cards/${result.file}. Next: npm run eval:leaderboard, ` +
        'then commit the trial files, the card and the leaderboard together.');
    return 0;
}

if (require.main === module) {
    try {
        process.exitCode = run(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = {run, parseArgs, USAGE};
