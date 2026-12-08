#!/usr/bin/env node
/*
 * Prints whether the futures access log verifies, how many lines it holds and its head. Exit code 1 if it does not
 * verify. See docs/futures-read-guard.md, "The access log" (issue #459).
 *
 *   npm run eval:futures-log -- --records-dir <records-dir>
 *   npm run eval:futures-log -- --records-dir <records-dir> --against origin/master   # also extend that copy
 *   npm run eval:futures-log -- --records-dir <records-dir> --expect-lines 1 --expect-head <sha256>
 *
 * The log lives in the private records store (issue #572): `<records-dir>/eval/futures-access.jsonl`, the store named
 * by `--records-dir` or FUTURES_RECORDS_DIR, which must pass the shape check (recordsstore.js checkShape).
 *
 * A hash chain cannot see lines cut off the end, and a deleted file reads as an empty log. `--against <ref>` names a
 * ref of the PUBLIC repository: the copy it compares with is the log at the store commit that ref's
 * eval/futures-records.sha256 names (`store-head`), and that copy must have the salted digest the file lists, so
 * the public commit, not the store's own history, fixes the copy. It sees the loss or change of lines published that
 * way, and only those: against a ref whose hash file lists no log (or that has no hash file) it checks nothing beyond
 * the chain, and it cannot see an unpublished line (such as the holdout read's, before its hash PR) being removed.
 * `--expect-lines` and `--expect-head` cover that window: they compare the log with a line count and head recorded
 * outside the repo (for example in an issue comment right after the read). A ref that does not exist, a store that
 * does not hold the named commit, or a copy with another sha256 is an error.
 */
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const guard = require('../../src/backtest/futuresguard');
const records = require('../../src/backtest/recordsstore');

const REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const HEAD_PATTERN = /^[0-9a-f]{64}$/;
const COUNT_PATTERN = /^(0|[1-9][0-9]{0,8})$/;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LOG_PATH = `eval/${guard.LOG_FILE}`;

const git = (args) =>
  execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The published copy of the log for the public `ref` (issue #572): '' when the ref's tree has no
 * eval/futures-records.sha256, or the file lists no log. Otherwise the log at the store commit the file names, which
 * must have the sha256 the file lists. Throws when the ref does not exist, git fails, the store does not hold the
 * commit or the copy differs (so an error never reads as an empty copy).
 * @param {string} ref  a ref of the public repository
 * @param {function(string[]): string} run       git in the public repository
 * @param {function(string[]): string} storeRun  git in the records store
 */
function readReference(ref, run = git, storeRun) {
  if (!REF_PATTERN.test(ref)) throw new Error(`Invalid git ref: ${ref}`);
  try {
    run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch (err) {
    throw new Error(`Unknown git ref: ${ref}`);
  }
  // ls-tree prints nothing for a path the tree does not hold, and fails on a real git error
  if (run(['ls-tree', '--name-only', `${ref}^{commit}`, '--', records.HASH_FILE]).trim() === '') return '';
  const published = records.parseHashFile(run(['show', `${ref}:${records.HASH_FILE}`]));
  const listed = published.entries.get(LOG_PATH);
  if (listed === undefined) return '';
  try {
    storeRun(['cat-file', '-e', `${published.head}^{commit}`]);
  } catch (err) {
    throw new Error(`The records store does not hold the commit ${published.head} that ${ref} names`);
  }
  if (storeRun(['ls-tree', '--name-only', published.head, '--', LOG_PATH]).trim() === '') {
    throw new Error(`The records store commit ${published.head} holds no ${LOG_PATH}`);
  }
  const text = storeRun(['show', `${published.head}:${LOG_PATH}`]);
  // The listed digest is salted with the store's salt at that commit (recordsstore.js)
  let saltText;
  try {
    saltText = storeRun(['show', `${published.head}:${records.SALT_FILE}`]);
  } catch (err) {
    saltText = null;
  }
  if (records.saltedDigest(records.parseSalt(saltText), text) !== listed) {
    throw new Error(`The log at the records store commit ${published.head} does not have the digest ${ref} lists`);
  }
  return text;
}

const USAGE = 'usage: [--records-dir <records-dir>] [--against <git ref>] [--expect-lines <n>] ' +
  '[--expect-head <sha256>]';

function parseArgs(argv) {
  const args = { against: null, lines: null, head: null, recordsDir: undefined };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === '--against' && value !== undefined) args.against = value;
    else if (argv[i] === '--records-dir' && value !== undefined) args.recordsDir = value;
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
 * @param {{evalDir?: string, readReference?: function(string): string, env?: Object, repoRoot?: string}} [options]
 *        tests only (`evalDir` stands in for the store)
 * @returns {number} the exit code
 */
function run(argv, out = console.log, options = {}) {
  const args = parseArgs(argv);
  let evalDir = options.evalDir;
  let storeRun = null;
  if (evalDir === undefined) {
    const store = records.checkShape(records.resolveRecordsDir(args.recordsDir, options.env || process.env), {
      repoRoot: options.repoRoot || REPO_ROOT,
    });
    evalDir = records.storePaths(store.root).evalDir;
    storeRun = store.git;
  }
  const read = options.readReference || ((ref) => readReference(ref, git, storeRun));
  const expectedPrefix = args.against === null ? undefined : read(args.against);
  const check = guard.checkFuturesLog({ evalDir, expectedPrefix });
  const problems = [];
  if (check.ok && args.lines !== null && check.count !== args.lines) {
    problems.push(`the log holds ${check.count} lines, ${args.lines} expected`);
  }
  if (check.ok && args.head !== null && check.head !== args.head) problems.push('the log head is not the expected one');
  out(`futures access log:  <records-dir>/${LOG_PATH}`);
  out(`verifies:            ${check.ok ? 'yes' : `NO (${check.error})`}`);
  out(check.ok ? `lines:               ${check.count}` : `lines verified:      ${check.count} (before the bad line)`);
  out(`log head:            ${check.head}`);
  if (args.against !== null) {
    const lines = expectedPrefix === '' ? 0 : expectedPrefix.replace(/\n$/, '').split('\n').length;
    out(`compared against:    ${args.against} (${lines} published line${lines === 1 ? '' : 's'})`);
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
    console.error(err.code ? `${err.code}: ${err.message}` : err.message);
    process.exitCode = 1;
  }
}

module.exports = { run, readReference };
