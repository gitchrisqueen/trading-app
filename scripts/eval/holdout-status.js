#!/usr/bin/env node
/*
 * Prints the holdout boundary, whether the access log verifies, and how many go/no-go reads
 * exist. Exit code 1 if the log does not verify. See docs/eval-holdout.md.
 *
 *   npm run eval:holdout
 *   npm run eval:holdout -- --against origin/master   # also require the log to extend that copy
 */
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const holdout = require('../../src/backtest/holdout');

const REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

function readReference(ref) {
  if (!REF_PATTERN.test(ref)) throw new Error(`Invalid git ref: ${ref}`);
  const spec = `${ref}:eval/${holdout.LOG_FILE}`;
  try {
    return execFileSync('git', ['show', spec], {
      cwd: path.resolve(__dirname, '..', '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    throw new Error(`Cannot read ${spec} from git`);
  }
}

function run(argv, out = console.log, options = {}) {
  let against = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--against') against = argv[++i];
    else throw new Error(`Unexpected argument: ${argv[i]}`);
  }
  const config = holdout.loadConfig(options.evalDir);
  const expectedPrefix = against ? readReference(against) : undefined;
  const check = holdout.checkLog({ evalDir: options.evalDir, expectedPrefix });
  out(`holdout start (UTC): ${config.holdoutStart}`);
  out(`holdout end (UTC):   ${config.holdoutEnd === null ? 'open-ended' : config.holdoutEnd}`);
  out(`boundary frozen at:  ${config.frozenAt}`);
  out(`access log verifies: ${check.ok ? 'yes' : `NO (${check.error})`}`);
  const reads = check.gonogoReads;
  out(`go/no-go reads:      ${reads}${reads > 1 ? ' (repeat reads: the holdout is burned)' : ''}`);
  if (check.count > reads) {
    out(`forward reads:       ${check.forwardReads} allowed, ${check.count - reads - check.forwardReads} refused`);
  }
  out(`log head:            ${check.head}`);
  if (against) out(`compared against:    ${against}`);
  return check.ok ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = { run };
