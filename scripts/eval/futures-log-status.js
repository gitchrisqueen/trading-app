#!/usr/bin/env node
/*
 * Prints whether the futures access log (eval/futures-access.jsonl) verifies, how many lines it holds and its head.
 * Exit code 1 if it does not verify. See docs/futures-read-guard.md, "The access log" (issue #459).
 *
 *   npm run eval:futures-log
 *   npm run eval:futures-log -- --against origin/master   # also require the log to extend that copy
 *
 * A hash chain cannot see lines cut off the end, and a deleted file reads as an empty log. `--against <ref>` closes
 * that gap: the log must start with exactly the lines committed on that ref. A ref that has no futures log yet is an
 * empty copy, which every log extends; a ref that does not exist is an error.
 */
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const guard = require('../../src/backtest/futuresguard');

const REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LOG_PATH = `eval/${guard.LOG_FILE}`;

const git = (args) =>
  execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** The committed copy of the log on `ref`: '' when the ref has no such file. Throws when the ref does not exist. */
function readReference(ref, run = git) {
  if (!REF_PATTERN.test(ref)) throw new Error(`Invalid git ref: ${ref}`);
  try {
    run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch (err) {
    throw new Error(`Unknown git ref: ${ref}`);
  }
  try {
    run(['cat-file', '-e', `${ref}:${LOG_PATH}`]);
  } catch (err) {
    return '';
  }
  return run(['show', `${ref}:${LOG_PATH}`]);
}

/**
 * @param {string[]} argv
 * @param {function(string): void} [out]
 * @param {{evalDir?: string, readReference?: function(string): string}} [options]  tests only
 * @returns {number} the exit code
 */
function run(argv, out = console.log, options = {}) {
  let against = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--against' && i + 1 < argv.length) against = argv[++i];
    else throw new Error(`Unexpected argument: ${argv[i]} (usage: [--against <git ref>])`);
  }
  const read = options.readReference || readReference;
  const expectedPrefix = against === null ? undefined : read(against);
  const check = guard.checkFuturesLog({ evalDir: options.evalDir, expectedPrefix });
  out(`futures access log:  ${LOG_PATH}`);
  out(`verifies:            ${check.ok ? 'yes' : `NO (${check.error})`}`);
  out(`lines:               ${check.count}`);
  out(`log head:            ${check.head}`);
  if (against !== null) {
    const lines = expectedPrefix === '' ? 0 : expectedPrefix.replace(/\n$/, '').split('\n').length;
    out(`compared against:    ${against} (${lines} committed line${lines === 1 ? '' : 's'})`);
  }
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

module.exports = { run, readReference };
