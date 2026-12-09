/*
 * Read guard for CME futures bars (ES, NQ, GC), issue #423. See docs/cme-futures-data.md.
 *
 * Every bar at or after FUTURES_BOUNDARY_MS (2025-12-01 00:00 UTC) is the futures holdout. A read whose range reaches
 * it is refused unless the caller passes an approval id that is listed in the freeze block of the futures
 * pre-registration (docs/go-no-go/preregistration-futures.md). Until that file and a filled block exist, every such
 * read is refused (fail closed). An open-ended range (no `to`) reaches the boundary, so it is refused too.
 *
 * Like the BTC guard this is for honest automation inside the repo, not a security boundary. It does not change
 * holdout.js (it reads four constants from it: the id cap, the genesis hash, the lock suffix and the eval folder);
 * the BTC windows stay as holdout.js defines them.
 *
 * Every allowed read past the boundary appends one line to the futures access log before the bars are read, in a hash
 * chain like the BTC log (docs/futures-read-guard.md). A log that does not verify, a held lock or a write error
 * refuses the read. The log is a data-derived record, so it lives in the private records store (issue #572,
 * recordsstore.js): `<records-dir>/eval/futures-access.jsonl`, the store named by the `recordsDir` option or by the
 * environment variable FUTURES_RECORDS_DIR. Without one, every read that would be logged is refused (NO_RECORDS_DIR);
 * the log is never written inside the public repository.
 *
 * The holdout command (futuresholdout.js, issue #441) makes one logged call for its whole range with
 * `withFuturesHoldoutRead`, which then opens a grant: inside it, a call with the same approval id for a range wholly
 * inside the logged one is allowed without a new line. `logRerunCause` appends the cause of the one re-run the
 * ruling allows, as a line of its own (`event: 'rerun-cause'`). `logEmissionBegin` appends the start of emission
 * (`event: 'emission-begin'`, issue #541) before the holdout command creates its emission marker.
 *
 * Time bounds are epoch milliseconds (finite numbers) or ISO 8601 strings that end in `Z`, such as
 * 2025-11-30T00:00:00Z. Anything else (a date with no time, an offset, a Date object) is refused with RANGE, so the
 * host time zone never decides a range. loadFuturesBars hands loadBars the parsed milliseconds.
 *
 * The options `docPath`, `evalDir` (the log's folder, instead of the store's), `now` and `commitSha` exist for tests.
 * They take effect only inside a Jest run (NODE_ENV is "test" and JEST_WORKER_ID is set); anywhere else they are
 * ignored (testOptions).
 *
 * The freeze block is the text between two marker lines, each alone on its line and appearing once in the document:
 *   <!-- futures-freeze:start -->
 *   - Futures-read approval id: `<id>`
 *   - Futures frozen commit: `<40 hex>`
 *   <!-- futures-freeze:end -->
 * An id is letters, digits, `.`, `_`, `-`, 1 to ID_MAX_LENGTH characters. A block that says "not yet filled" refuses
 * every read; any other deviation makes the block invalid, which also refuses.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { ID_MAX_LENGTH, GENESIS_PREV, LOCK_SUFFIX, DEFAULT_EVAL_DIR } = require('./holdout');
const { loadBarsBehindFuturesGuard } = require('./barstore');
const records = require('./recordsstore');

const FUTURES_BOUNDARY_MS = Date.UTC(2025, 11, 1);
const LOG_FILE = 'futures-access.jsonl';
const MAX_TIME_MS = 8.64e15;
const ISO_Z = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?Z$/;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PREREG_DOC = path.resolve(REPO_ROOT, 'docs', 'go-no-go', 'preregistration-futures.md');
const FREEZE_START = '<!-- futures-freeze:start -->';
const FREEZE_END = '<!-- futures-freeze:end -->';
const FREEZE_ID_LINE = /^- Futures-read approval id: `([A-Za-z0-9][A-Za-z0-9._-]{0,63})`$/;
const FREEZE_COMMIT_LINE = /^- Futures frozen commit: `?[0-9a-f]{40}`?$/;
/** A re-run cause line (issue #441): the attempt it opens and one line of text. */
const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CAUSE_MAX_LENGTH = 500;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const validCause = (cause) =>
  typeof cause === 'string' && cause.trim() !== '' && cause.length <= CAUSE_MAX_LENGTH && !/[\r\n]/.test(cause);

const WHERE_TO_LOOK =
  'The approval id is listed in docs/go-no-go/preregistration-futures.md; see docs/futures-read-guard.md.';

class FuturesGuardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FuturesGuardError';
    this.code = code;
  }
}

const indexesOf = (lines, needle) =>
  lines.reduce((acc, line, i) => (line.includes(needle) ? acc.concat(i) : acc), []);

/** Reads the allowed approval ids from the document text. Pure; fails closed. Returns { status, ids, message }. */
function parseFuturesFreeze(text) {
  const invalid = (message) => ({ status: 'invalid', ids: [], message });
  if (typeof text !== 'string') return invalid('the futures pre-registration could not be read');
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const starts = indexesOf(lines, 'futures-freeze:start');
  const ends = indexesOf(lines, 'futures-freeze:end');
  if (starts.length !== 1 || ends.length !== 1) return invalid('the freeze block markers must each appear once');
  if (lines[starts[0]] !== FREEZE_START || lines[ends[0]] !== FREEZE_END || starts[0] >= ends[0]) {
    return invalid('the freeze block markers must be alone on their lines, start before end');
  }
  const block = lines.slice(starts[0] + 1, ends[0]);
  if (block.some((line) => /not yet filled/i.test(line))) {
    return { status: 'unfilled', ids: [], message: 'the futures freeze block is not yet filled' };
  }
  if (block.some((line) => line.includes('<!--') || line.includes('-->') || line.trimStart().startsWith('```'))) {
    return invalid('the freeze block holds a comment or code fence');
  }
  const ids = [];
  for (const line of block) {
    const m = FREEZE_ID_LINE.exec(line);
    if (m) ids.push(m[1]);
    else if (/Futures-read approval id/i.test(line)) return invalid('an approval id line is in the wrong format');
  }
  if (ids.length === 0) return invalid('the freeze block lists no approval id');
  if (new Set(ids).size !== ids.length) return invalid('the freeze block lists an approval id twice');
  if (block.filter((line) => FREEZE_COMMIT_LINE.test(line)).length !== 1) {
    return invalid('the freeze block needs exactly one "- Futures frozen commit:" line with a 40-character SHA');
  }
  return { status: 'ok', ids, message: null };
}

function loadFuturesFreeze(docPath = DEFAULT_PREREG_DOC) {
  let text = null;
  try {
    text = fs.readFileSync(docPath, 'utf8');
  } catch (err) {
    text = null;
  }
  return parseFuturesFreeze(text);
}

/** True inside a Jest run only. Jest sets both; a plain `node` run sets neither, so a script cannot reach the seam. */
const inTestRun = () => process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined;

/** The test-only options (`docPath`, `evalDir`, `now`, `commitSha`) outside a Jest run become `{}`. */
function testOptions(options = {}) {
  if (!inTestRun()) return {};
  const { docPath, evalDir, now, commitSha } = options;
  return { docPath, evalDir, now, commitSha };
}

/** Epoch ms from a finite number or an ISO 8601 string that ends in `Z` and names a real calendar day. */
function boundMs(value, label) {
  const bad = () =>
    new FuturesGuardError('RANGE', `Invalid ${label}: ${String(value)}. Use epoch ms or ISO 8601 with Z`);
  if (typeof value === 'number') {
    // Beyond +/-8.64e15 ms a Date is invalid, so such a bound could not be logged.
    if (!Number.isFinite(value) || Math.abs(value) > MAX_TIME_MS) throw bad();
    return value;
  }
  const m = typeof value === 'string' ? ISO_Z.exec(value) : null;
  if (m === null) throw bad();
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  // A day past the end of the month rolls into the next month, so a month that moved means the date is not real.
  if (day.getUTCFullYear() !== Number(m[1]) || day.getUTCMonth() !== Number(m[2]) - 1) throw bad();
  return Date.parse(value);
}

const optionalBound = (value, label) => (value === undefined || value === null ? null : boundMs(value, label));

// ------------------------------------------------------------------ access log

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const toIso = (ms) => new Date(ms).toISOString();
const isIsoOrNull = (v) => v === null || (typeof v === 'string' && Number.isFinite(Date.parse(v)));

/**
 * A read line has no `event`. A re-run cause line has `event: 'rerun-cause'`, an attempt, a cause and no range. An
 * emission-begin line (issue #541) has `event: 'emission-begin'`, an attempt, the sha256 of the attempt's record
 * (required), no cause and no range.
 */
function validEvent(entry) {
  if (entry.event === undefined) return true;
  if (entry.event === 'emission-begin') {
    return (
      typeof entry.attempt === 'string' &&
      ATTEMPT_ID.test(entry.attempt) &&
      entry.cause === undefined &&
      typeof entry.record_sha256 === 'string' &&
      SHA256_HEX.test(entry.record_sha256) &&
      entry.from === null &&
      entry.to === null
    );
  }
  return (
    entry.event === 'rerun-cause' &&
    typeof entry.attempt === 'string' &&
    ATTEMPT_ID.test(entry.attempt) &&
    validCause(entry.cause) &&
    (entry.record_sha256 === undefined || SHA256_HEX.test(entry.record_sha256)) &&
    entry.from === null &&
    entry.to === null
  );
}

function validEntry(entry, index) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    entry.seq === index + 1 &&
    typeof entry.time === 'string' &&
    Number.isFinite(Date.parse(entry.time)) &&
    typeof entry.approvalId === 'string' &&
    entry.approvalId !== '' &&
    entry.approvalId.length <= ID_MAX_LENGTH &&
    isIsoOrNull(entry.from) &&
    isIsoOrNull(entry.to) &&
    entry.boundary === toIso(FUTURES_BOUNDARY_MS) &&
    /^[0-9a-f]{40}$/.test(entry.commit) &&
    typeof entry.prev === 'string' &&
    validEvent(entry)
  );
}

/** The lines of a log text, without the final newline. An empty or missing text has none. */
const logLines = (text) => (text === null || text === '' ? [] : text.replace(/\n$/, '').split('\n'));

/**
 * Check the log text: each line well formed, `seq` counting from 1, and `prev` equal to the sha256 of the line
 * before it (all zeros for the first). `options.expectedPrefix` is an earlier copy of the log (for example the one
 * committed on the base branch): the log must then start with exactly its lines, which is the only way to see lines
 * cut off the end or a deleted file (issue #459). Pure. Returns { ok, count, head, error }.
 */
function checkFuturesLogText(text, options = {}) {
  const chain = checkChain(text);
  if (!chain.ok || options.expectedPrefix === undefined || options.expectedPrefix === null) return chain;
  const lines = logLines(text);
  const expected = logLines(options.expectedPrefix);
  if (expected.length > lines.length) {
    return { ...chain, ok: false, error: 'log has fewer lines than the reference copy' };
  }
  const differs = expected.findIndex((line, i) => line !== lines[i]);
  if (differs >= 0) {
    return { ...chain, ok: false, error: `line ${differs + 1} differs from the reference copy` };
  }
  return chain;
}

/** The hash chain alone (see checkFuturesLogText). */
function checkChain(text) {
  const result = (ok, count, head, error) => ({ ok, count, head, error: error || null });
  if (text === null || text === '') return result(true, 0, GENESIS_PREV, null);
  if (!text.endsWith('\n')) return result(false, 0, GENESIS_PREV, 'last line is not newline-terminated');
  const lines = text.slice(0, -1).split('\n');
  let prev = GENESIS_PREV;
  for (let i = 0; i < lines.length; i++) {
    let entry = null;
    try {
      entry = JSON.parse(lines[i]);
    } catch (err) {
      return result(false, i, prev, `line ${i + 1} is not valid JSON`);
    }
    if (!validEntry(entry, i)) return result(false, i, prev, `line ${i + 1} is malformed or out of sequence`);
    if (entry.prev !== prev) return result(false, i, prev, `line ${i + 1} does not chain to the line before it`);
    prev = sha256(lines[i]);
  }
  return result(true, lines.length, prev, null);
}

function readLog(logPath) {
  try {
    return fs.readFileSync(logPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

const logPathFor = (evalDir) => path.join(evalDir || DEFAULT_EVAL_DIR, LOG_FILE);

/**
 * The folder of the access log a logged call appends to (issue #572): `<records-dir>/eval` of the store that
 * `rawOptions.recordsDir` names (checked: recordsstore.checkShape), else the test-only `evalDir` (Jest only), else the
 * store FUTURES_RECORDS_DIR names (outside Jest). Without one the call is refused with NO_RECORDS_DIR, so no line is
 * ever written inside the public repository. A store that fails the shape check refuses with its own code.
 */
function logDirFor(rawOptions = {}) {
  const fromStore = (dir) => {
    try {
      const evalDir = records.storePaths(records.checkShape(dir, { repoRoot: REPO_ROOT }).root).evalDir;
      fs.mkdirSync(evalDir, { recursive: true });
      return evalDir;
    } catch (err) {
      if (err instanceof records.RecordsStoreError) throw new FuturesGuardError(err.code, err.message);
      const why = err.code || err.message;
      throw new FuturesGuardError('LOG_IO', `The futures access log's folder cannot be made (${why})`);
    }
  };
  if (rawOptions.recordsDir) return fromStore(rawOptions.recordsDir);
  const seam = testOptions(rawOptions).evalDir;
  if (seam) return seam;
  // The variable is read outside a Jest run only, so a developer's shell setting never reaches a test's log
  const env = inTestRun() ? '' : process.env[records.RECORDS_ENV];
  if (env) return fromStore(env);
  throw new FuturesGuardError(
    'NO_RECORDS_DIR',
    'The futures access log lives in the private records store: name it with --records-dir <records-dir> or ' +
      `${records.RECORDS_ENV} (docs/futures-holdout.md, "Where the T28 records live"). Nothing was read or logged.`
  );
}

/**
 * Reads and checks the futures access log in `options.evalDir` (default: the repo's eval folder). With
 * `options.expectedPrefix` the log must also extend that copy (see checkFuturesLogText).
 */
function checkFuturesLog(options = {}) {
  return checkFuturesLogText(readLog(logPathFor(options.evalDir)), { expectedPrefix: options.expectedPrefix });
}

/** Holds `<log>.lock` (O_EXCL) around `work()`. A held lock is never removed here: remove it by hand. */
function withLogLock(logPath, work) {
  const lock = `${logPath}${LOCK_SUFFIX}`;
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw new FuturesGuardError(
        'LOG_LOCKED',
        `The futures access log is locked (${path.basename(lock)} exists): another read is in progress, or a crash ` +
          'left the lock. Confirm no run is active, then remove the lock file by hand. See docs/futures-read-guard.md.'
      );
    }
    throw err;
  }
  try {
    return work();
  } finally {
    try {
      fs.closeSync(fd);
    } finally {
      fs.unlinkSync(lock);
    }
  }
}

function resolveCommit(given) {
  if (typeof given === 'string' && /^[0-9a-f]{40}$/.test(given)) return given;
  let out = '';
  try {
    out = childProcess.execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    out = '';
  }
  if (!/^[0-9a-f]{40}$/.test(out)) {
    throw new FuturesGuardError('NO_COMMIT', 'Cannot resolve the git commit SHA for the futures access log');
  }
  return out;
}

/**
 * Appends one line under the lock, after the log verifies. `fields` are the line's own fields; seq, time, boundary,
 * commit and prev are added here. Any failure throws. Returns the record.
 */
function appendLine(fields, options, logDir) {
  const logPath = logPathFor(logDir);
  try {
    return withLogLock(logPath, () => {
      const prior = readLog(logPath);
      const check = checkFuturesLogText(prior);
      if (!check.ok) {
        throw new FuturesGuardError('LOG_BROKEN', `The futures access log does not verify: ${check.error}`);
      }
      const now = options.now === undefined || options.now === null ? Date.now() : boundMs(options.now, 'now');
      const { event, attempt, cause, recordSha256, approvalId, from, to } = fields;
      const record = Object.assign(
        { seq: check.count + 1, time: toIso(now) },
        event === undefined ? {} : { event, attempt, cause },
        recordSha256 === undefined ? {} : { record_sha256: recordSha256 },
        { approvalId, from, to, boundary: toIso(FUTURES_BOUNDARY_MS), commit: resolveCommit(options.commitSha) },
        { prev: check.head }
      );
      fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');
      return record;
    });
  } catch (err) {
    if (err instanceof FuturesGuardError) throw err;
    throw new FuturesGuardError('LOG_IO', `The futures access log cannot be written (${err.code || err.message})`);
  }
}

/** Appends the line for one allowed read. Any failure throws, so the read does not happen. Returns the record. */
function logAllowedRead({ fromMs, toMs, approvalId }, options, rawOptions) {
  const logDir = logDirFor(rawOptions);
  return appendLine(
    { approvalId, from: fromMs === null ? null : toIso(fromMs), to: toMs === null ? null : toIso(toMs) },
    options,
    logDir
  );
}

// ------------------------------------------------------------------ the holdout read (issue #441)

/*
 * The holdout command reads several contracts of several cells over one range. withFuturesHoldoutRead() makes ONE
 * logged call for the whole range and then runs `work` with a grant: a call that passes the same approval id for a
 * range wholly inside the logged one (both ends given, `to` after `from`) is allowed without a new line. The freeze
 * block is still read on every such call and must still list the id. The grant is in memory, ends when `work` ends or
 * throws, and cannot be opened while another is open. Nothing else changes: a call without the id, or outside the
 * range, is decided as before.
 */
let activeGrant = null;

function grantCovers(approvalId, fromMs, toMs) {
  return (
    activeGrant !== null &&
    approvalId === activeGrant.approvalId &&
    fromMs !== null &&
    toMs !== null &&
    toMs > fromMs &&
    fromMs >= activeGrant.fromMs &&
    toMs <= activeGrant.toMs
  );
}

/**
 * The open grant ({ approvalId, fromMs, toMs, recordsDir }), or null. `recordsDir` is the store the read was logged to
 * (undefined in the test-only layout): the calendar overlay of the read is checked against it (issue #571).
 */
function activeFuturesGrant() {
  return activeGrant === null
    ? null
    : {
        approvalId: activeGrant.approvalId,
        fromMs: activeGrant.fromMs,
        toMs: activeGrant.toMs,
        recordsDir: activeGrant.recordsDir,
      };
}

/**
 * Make the one logged call for `request` ({ from, to, approvalId }, both ends required, `to` past the boundary), then
 * run `work(record)` with a grant for that range. A refusal throws before `work` starts, so nothing is read.
 * Returns what `work` returns. Options as assertFuturesRead (test-only `docPath`, `evalDir`, `now`, `commitSha`).
 */
async function withFuturesHoldoutRead(request = {}, rawOptions = {}, work) {
  if (activeGrant !== null) throw new FuturesGuardError('READ_OPEN', 'A futures holdout read is already open');
  const fromMs = optionalBound(request.from, 'from');
  const toMs = optionalBound(request.to, 'to');
  if (fromMs === null || toMs === null || toMs <= FUTURES_BOUNDARY_MS) {
    throw new FuturesGuardError('RANGE', 'A holdout read names both ends of its range, which reaches the boundary');
  }
  const record = assertFuturesRead(request, rawOptions);
  const options = testOptions(rawOptions);
  activeGrant = {
    approvalId: request.approvalId,
    fromMs,
    toMs,
    docPath: options.docPath,
    recordsDir: rawOptions.recordsDir,
  };
  try {
    return await work(record);
  } finally {
    activeGrant = null;
  }
}

/**
 * Append the cause of a re-run (issue #441, the ruling of 2026-12-08): one line with `event: 'rerun-cause'`, the
 * attempt it opens, the cause (one line, at most 500 characters), the approval id and no range. The id must be listed
 * in the freeze block. Whether a re-run is allowed at all is futuresholdout.js's decision, not this function's.
 * `recordSha256` (optional, 64 hex digits) is the sha256 of a file the line pins into the chain; the holdout command
 * passes the first attempt's record, so a later edit of that record no longer matches. Returns the record.
 */
function logRerunCause({ approvalId, attempt, cause, recordSha256 } = {}, rawOptions = {}) {
  const options = testOptions(rawOptions);
  if (typeof approvalId !== 'string' || approvalId === '' || approvalId.length > ID_MAX_LENGTH) {
    throw new FuturesGuardError('BAD_APPROVAL', 'The approval id is not a valid id');
  }
  if (typeof attempt !== 'string' || !ATTEMPT_ID.test(attempt) || !validCause(cause)) {
    const why = `A re-run cause names its attempt and is one line of 1 to ${CAUSE_MAX_LENGTH} characters`;
    throw new FuturesGuardError('BAD_CAUSE', why);
  }
  if (recordSha256 !== undefined && !(typeof recordSha256 === 'string' && SHA256_HEX.test(recordSha256))) {
    throw new FuturesGuardError('BAD_CAUSE', 'The pinned record hash is not 64 hex digits');
  }
  const freeze = loadFuturesFreeze(options.docPath);
  if (freeze.status !== 'ok') throw new FuturesGuardError('FREEZE_UNREADY', `${freeze.message}. ${WHERE_TO_LOOK}`);
  if (!freeze.ids.includes(approvalId)) {
    throw new FuturesGuardError('BAD_APPROVAL', `The approval id is not listed in the freeze block. ${WHERE_TO_LOOK}`);
  }
  const logDir = logDirFor(rawOptions);
  return appendLine(
    { event: 'rerun-cause', attempt, cause, recordSha256, approvalId, from: null, to: null },
    options,
    logDir
  );
}

/**
 * Append the start of emission (issue #541): one line with `event: 'emission-begin'`, the attempt, the sha256 of that
 * attempt's record as it stands (64 lowercase hex digits, required), the approval id and no range. The holdout command
 * calls it before it creates the emission marker, so a chain that holds the line for an attempt shows that its output
 * began, whatever the marker, record, result file and run folders say later. The id must be listed in the freeze
 * block. Whether the attempt may begin is futuresholdout.js's decision, not this function's. Returns the record.
 */
function logEmissionBegin({ approvalId, attempt, recordSha256 } = {}, rawOptions = {}) {
  const options = testOptions(rawOptions);
  if (typeof approvalId !== 'string' || approvalId === '' || approvalId.length > ID_MAX_LENGTH) {
    throw new FuturesGuardError('BAD_APPROVAL', 'The approval id is not a valid id');
  }
  if (typeof attempt !== 'string' || !ATTEMPT_ID.test(attempt)) {
    throw new FuturesGuardError('BAD_ATTEMPT', 'An emission-begin line names its attempt');
  }
  if (typeof recordSha256 !== 'string' || !SHA256_HEX.test(recordSha256)) {
    throw new FuturesGuardError('BAD_RECORD_HASH', 'An emission-begin line carries the record hash: 64 hex digits');
  }
  const freeze = loadFuturesFreeze(options.docPath);
  if (freeze.status !== 'ok') throw new FuturesGuardError('FREEZE_UNREADY', `${freeze.message}. ${WHERE_TO_LOOK}`);
  if (!freeze.ids.includes(approvalId)) {
    throw new FuturesGuardError('BAD_APPROVAL', `The approval id is not listed in the freeze block. ${WHERE_TO_LOOK}`);
  }
  const logDir = logDirFor(rawOptions);
  return appendLine(
    { event: 'emission-begin', attempt, recordSha256, approvalId, from: null, to: null },
    options,
    logDir
  );
}

/**
 * Throws FuturesGuardError unless the read is allowed, and logs an allowed read past the boundary (see the header).
 * `from` and `to` are as for loadBars (`to` exclusive; a missing `to` means no end) but must be epoch ms or ISO with
 * `Z`. A range that ends at or before the boundary needs nothing and logs nothing. Otherwise the read needs a listed
 * approval id: codes PAST_BOUNDARY (no id), FREEZE_UNREADY (missing, unfilled or invalid document), BAD_APPROVAL,
 * RANGE (bad or inverted bounds), then LOG_BROKEN, LOG_LOCKED, LOG_IO, NO_COMMIT from the access log.
 * Returns the log record, or null when the read needs no id.
 */
function assertFuturesRead({ from, to, approvalId } = {}, rawOptions = {}) {
  const options = testOptions(rawOptions);
  const fromMs = optionalBound(from, 'from');
  const toMs = optionalBound(to, 'to');
  if (toMs !== null && toMs <= FUTURES_BOUNDARY_MS) return null;
  const refuse = (code, why) => {
    throw new FuturesGuardError(
      code,
      `Futures bars at or after 2025-12-01T00:00:00Z are locked: ${why}. ${WHERE_TO_LOOK}`
    );
  };
  if (approvalId === undefined || approvalId === null || approvalId === '') {
    refuse('PAST_BOUNDARY', 'this read needs the futures approval id');
  }
  if (typeof approvalId !== 'string' || approvalId.length > ID_MAX_LENGTH) {
    refuse('BAD_APPROVAL', 'the approval id is not a valid id');
  }
  if (grantCovers(approvalId, fromMs, toMs)) {
    // Inside the holdout read: the one logged call already holds this range. The freeze block must still list the id.
    const held = loadFuturesFreeze(activeGrant.docPath);
    if (held.status !== 'ok') refuse('FREEZE_UNREADY', held.message);
    if (!held.ids.includes(approvalId)) refuse('BAD_APPROVAL', 'the approval id is not listed in the freeze block');
    return { granted: true };
  }
  const freeze = loadFuturesFreeze(options.docPath);
  if (freeze.status !== 'ok') refuse('FREEZE_UNREADY', freeze.message);
  if (!freeze.ids.includes(approvalId)) refuse('BAD_APPROVAL', 'the approval id is not listed in the freeze block');
  if (fromMs !== null && toMs !== null && toMs <= fromMs) {
    throw new FuturesGuardError('RANGE', '"to" must be after "from"');
  }
  return logAllowedRead({ fromMs, toMs, approvalId }, options, rawOptions);
}

/**
 * loadBars behind the guard. Same options as loadBars, plus `approvalId`. `docPath`, `evalDir`, `now` and
 * `commitSha` are for tests and ignored outside a Jest run. loadBars gets the bounds as epoch ms.
 */
function loadFuturesBars({ approvalId, docPath, evalDir, now, commitSha, recordsDir, ...rest } = {}) {
  const request = { from: rest.from, to: rest.to, approvalId };
  assertFuturesRead(request, { docPath, evalDir, now, commitSha, recordsDir });
  const bounds = {};
  if (rest.from !== undefined && rest.from !== null) bounds.from = boundMs(rest.from, 'from');
  if (rest.to !== undefined && rest.to !== null) bounds.to = boundMs(rest.to, 'to');
  return loadBarsBehindFuturesGuard({ ...rest, ...bounds });
}

/**
 * The final-settlements reader behind the same boundary (issues #547 and #555). Settlements are not bars, but a row
 * whose session date is at or after 2025-12-01 is holdout data all the same, so this reader filters while it reads:
 * a row dated on or after the read's last day is counted and dropped before it is parsed further, and never reaches
 * the caller. The last day is 2025-12-01, or, for a read with `to` (epoch ms or ISO with Z, as for loadFuturesBars),
 * the UTC day of `to` if that is earlier. A read with an approval id follows loadFuturesBars' rules exactly
 * (`assertFuturesRead` with the same `from`, `to` and id): past the boundary it needs a listed id; inside the holdout
 * command's open grant it logs no line, outside it logs one. A read with no id and a `to` past the boundary refuses
 * (PAST_BOUNDARY). The last day for a read with an id is the UTC day of `to` (none for an allowed open-ended read):
 * a CME settlement of trade date D is published on D, before the next UTC midnight, so every row kept was published
 * before `to`.
 * It checks settlements.csv against the sha256 the dataset's top-level manifest lists.
 * Returns an array of `{symbol, sessionDate, price, flags}`, with `.heldBack` (the count of rows dropped by date).
 */
const SETTLEMENTS_FILE = 'settlements.csv';
const SETTLEMENTS_COLUMNS = 'symbol,instrument_id,session_date,settlement_price,stat_flags';
const SESSION_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BOUNDARY_DAY = toIso(FUTURES_BOUNDARY_MS).slice(0, 10);

function settlementsLastDay({ from, to, approvalId, docPath, evalDir, now, commitSha, recordsDir }) {
  const withId = approvalId !== undefined && approvalId !== null;
  const hasTo = to !== undefined && to !== null;
  if (withId || hasTo) assertFuturesRead({ from, to, approvalId }, { docPath, evalDir, now, commitSha, recordsDir });
  const toDay = hasTo ? toIso(boundMs(to, 'to')).slice(0, 10) : null;
  // An allowed open-ended read with an id (logged like an open-ended bar read) has no last day
  if (withId) return toDay === null ? '9999-12-31' : toDay;
  return toDay !== null && toDay < BOUNDARY_DAY ? toDay : BOUNDARY_DAY;
}

function loadFuturesSettlements({ dataset, approvalId, from, to, docPath, evalDir, now, commitSha, recordsDir } = {}) {
  const lastDay = settlementsLastDay({ from, to, approvalId, docPath, evalDir, now, commitSha, recordsDir });
  if (typeof dataset !== 'string' || dataset === '') throw new FuturesGuardError('MANIFEST', 'dataset is required');
  let top;
  let text;
  try {
    top = JSON.parse(fs.readFileSync(path.join(dataset, 'manifest.json'), 'utf8'));
    text = fs.readFileSync(path.join(dataset, SETTLEMENTS_FILE));
  } catch (err) {
    throw new FuturesGuardError('MANIFEST', `Cannot read the dataset manifest or ${SETTLEMENTS_FILE}`);
  }
  const entry = top && top.files ? top.files[SETTLEMENTS_FILE] : undefined;
  if (!entry || entry.sha256 !== sha256(text)) {
    throw new FuturesGuardError('SHA_MISMATCH', `${SETTLEMENTS_FILE} does not match the dataset manifest`);
  }
  const lines = text.toString('utf8').split('\n').filter((l) => l !== '');
  if (lines[0] !== SETTLEMENTS_COLUMNS) {
    throw new FuturesGuardError('MANIFEST', `${SETTLEMENTS_FILE} has an unknown header`);
  }
  const rows = [];
  let heldBack = 0;
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    if (f.length !== 5 || !SESSION_DATE.test(f[2]) || (f[2] < lastDay && !(Number(f[3]) > 0))) {
      throw new FuturesGuardError('MANIFEST', `${SETTLEMENTS_FILE} has a malformed row`);
    }
    if (f[2] >= lastDay) {
      heldBack++;
      continue;
    }
    rows.push({ symbol: f[0], sessionDate: f[2], price: Number(f[3]), flags: Number(f[4]) });
  }
  rows.heldBack = heldBack;
  return rows;
}

module.exports = {
  FuturesGuardError,
  loadFuturesSettlements,
  FUTURES_BOUNDARY_MS,
  parseFuturesFreeze,
  loadFuturesFreeze,
  assertFuturesRead,
  loadFuturesBars,
  checkFuturesLog,
  checkFuturesLogText,
  withFuturesHoldoutRead,
  activeFuturesGrant,
  logRerunCause,
  logEmissionBegin,
  testOptions,
  logDirFor,
  DEFAULT_PREREG_DOC,
  LOG_FILE,
  LOCK_SUFFIX,
};
