#!/usr/bin/env node
/*
 * The futures holdout read (docs/go-no-go/preregistration-futures.md section 7; issue #441; docs/futures-holdout.md).
 * Backtest only: nothing here places an order or talks to an exchange.
 *
 *   npm run eval:futures-holdout -- --records-dir <records-dir> --sets <file> --score <file>   # the one read
 *   npm run eval:futures-holdout -- --records-dir <records-dir> --log-rerun-cause "<one line>" # a re-run's cause
 *   npm run eval:futures-holdout -- --check-freeze             # the freeze PR: is the block readable?
 *
 * `--records-dir` names the private records store (issue #572; or set FUTURES_RECORDS_DIR): every record of the read
 * is written there, and the score record and the sets file are files of the store. `--score` names the committed
 * futures-score.json of the fsd-score run: the read is refused unless it shows the pooled out-of-sample result and A8
 * passed for the frozen commit, dataset manifest and configs (issue #525).
 *
 * Exit codes: 0 the read finished and its result is written; 1 refused before any bar was read; 2 the read was made
 * and did not finish (see the record under <records-dir>/eval/futures-holdout/).
 */
'use strict';

const holdout = require('../../src/backtest/futuresholdout');

const USAGE = 'usage: [--records-dir <records-dir>] (--sets <file> --score <file> | --log-rerun-cause "<cause>") ' +
    '| --check-freeze';

function parseArgs(argv) {
    if (argv.length === 1 && argv[0] === '--check-freeze') return {checkFreeze: true};
    const args = {};
    for (let i = 0; i < argv.length; i += 2) {
        const value = argv[i + 1];
        if (value === undefined) throw new Error(`Missing value for ${argv[i]} (${USAGE})`);
        if (argv[i] === '--sets') args.sets = value;
        else if (argv[i] === '--score') args.score = value;
        else if (argv[i] === '--log-rerun-cause') args.cause = value;
        else if (argv[i] === '--records-dir') args.recordsDir = value;
        else throw new Error(`Unexpected argument: ${argv[i]} (${USAGE})`);
    }
    if ((args.sets === undefined) === (args.cause === undefined)) throw new Error(USAGE);
    if (args.cause !== undefined && args.score !== undefined) throw new Error(USAGE);
    return args;
}

/**
 * @param {string[]} argv
 * @param {Object} [options]  tests only: passed to the command (its seams take effect only in a Jest run)
 * @returns {Promise<number>} the exit code
 */
async function main(argv, options = {}) {
    const print = options.print || ((m) => process.stdout.write(`${m}\n`));
    let args;
    try {
        args = parseArgs(argv);
    } catch (error) {
        print(error.message);
        return 1;
    }
    const store = args.recordsDir === undefined ? {} : {recordsDir: args.recordsDir};
    try {
        if (args.checkFreeze) {
            const f = holdout.checkFreeze(options);
            print(`freeze block readable: approval id ${holdout.APPROVAL_ID}, frozen commit ${f.frozenCommit}, ` +
                `dataset manifest.json sha256 ${f.manifestSha256}, ${Object.keys(f.configs).length} config lines`);
            return 0;
        }
        if (args.cause !== undefined) {
            const line = holdout.logRerunCause(Object.assign({}, options, {cause: args.cause}, store));
            print(`Logged the re-run cause for ${line.attempt}: access log line ${line.seq}. Record it in the ` +
                'Decision-Log before the re-run.');
            return 0;
        }
        await holdout.runFuturesHoldout(Object.assign({}, options, {sets: args.sets, score: args.score, print},
            store));
        return 0;
    } catch (error) {
        print(`[futures-holdout] ${error.name || 'Error'}${error.code ? ` ${error.code}` : ''}: ${error.message}`);
        return holdout.exitCodeOf(error);
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    });
}

module.exports = {main, parseArgs};
