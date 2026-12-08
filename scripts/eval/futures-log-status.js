#!/usr/bin/env node
/*
 * Prints whether the futures access log (eval/futures-access.jsonl) verifies, how many lines it holds and its head.
 * Exit code 1 if it does not verify. See docs/futures-read-guard.md, "The access log" (issue #459).
 *
 *   npm run eval:futures-log
 *   npm run eval:futures-log -- --against origin/master   # also require the log to extend that copy
 *   npm run eval:futures-log -- --expect-lines 1 --expect-head <sha256>   # also require the values recorded earlier
 *
 * A hash chain cannot see lines cut off the end, and a deleted file reads as an empty log. `--against <ref>` sees the
 * loss or change of lines committed on that ref, and only those: against a ref with no futures log it checks nothing
 * beyond the chain, and it cannot see an uncommitted line (such as the holdout read's, before its PR) being removed.
 * `--expect-lines` and `--expect-head` cover that window: they compare the log with a line count and head recorded
 * outside the repo (for example in an issue comment right after the read). A ref that does not exist is an error.
 */
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const guard = require('../../src/backtest/futuresguard');

const REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const HEAD_PATTERN = /^[0-9a-f]{64}$/;
const COUNT_PATTERN = /^(0|[1-9][0-9]{0,8})$/;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LOG_PATH = `eval/${guard.LOG_FILE}`;

const git = (args) =>
  execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The committed copy of the log on `ref`: '' when the ref's tree has no such file. Throws when the ref does not
 * exist or git fails (so a git error never reads as an empty copy).
 */
function readReference(ref, run = git) {
  if (!REF_PATTERN.test(ref)) throw new Error(`Invalid git ref: ${ref}`);
  try {
    run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch (err) {
    throw new Error(`Unknown git ref: ${ref}`);
  }
  // ls-tree prints nothing for a path the tree does not hold, and fails on a real git error
  if (run(['ls-tree', '--name-only', `${ref}^{commit}`, '--', LOG_PATH]).trim() === '') return '';
  return run(['show', `${ref}:${LOG_PATH}`]);
}

const USAGE = 'usage: [--against <git ref>] [--expect-lines <n>] [--expect-head <sha256>]';

function parseArgs(argv) {
  const args = { against: null, lines: null, head: null };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === '--against' && value !== undefined) args.against = value;
    else if (argv[i] === '--expect-lines' && value !== undefined && COUNT_PATTERN.test(value)) {
      args.lines = Number(value);
    } else if (argv[i] === '--expect-head' && value !== undefined && HEAD_PATTERN.test(value)) args.head = value;
    else throw new Error(`Unexpected argument: ${argv[i]} (${USAGE})`);
    i++;
  }
  return args;
}

/**
 * @param {string[]} argv
 * @param {function(string): void} [out]
 * @param {{evalDir?: string, readReference?: function(string): string}} [options]  tests only
 * @returns {number} the exit code
 */
function run(argv, out = console.log, options = {}) {
  const args = parseArgs(argv);
  const read = options.readReference || readReference;
  const expectedPrefix = args.against === null ? undefined : read(args.against);
  const check = guard.checkFuturesLog({ evalDir: options.evalDir, expectedPrefix });
  const problems = [];
  if (check.ok && args.lines !== null && check.count !== args.lines) {
    problems.push(`the log holds ${check.count} lines, ${args.lines} expected`);
  }
  if (check.ok && args.head !== null && check.head !== args.head) problems.push('the log head is not the expected one');
  out(`futures access log:  ${LOG_PATH}`);
  out(`verifies:            ${check.ok ? 'yes' : `NO (${check.error})`}`);
  out(check.ok ? `lines:               ${check.count}` : `lines verified:      ${check.count} (before the bad line)`);
  out(`log head:            ${check.head}`);
  if (args.against !== null) {
    const lines = expectedPrefix === '' ? 0 : expectedPrefix.replace(/\n$/, '').split('\n').length;
    out(`compared against:    ${args.against} (${lines} committed line${lines === 1 ? '' : 's'})`);
  }
  if (args.lines !== null || args.head !== null) {
    const verdict = !check.ok ? 'not checked (the log does not verify)' :
      problems.length ? `NO (${problems.join('; ')})` : 'yes';
    out(`expected values:     ${verdict}`);
  }
  return check.ok && problems.length === 0 ? 0 : 1;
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
