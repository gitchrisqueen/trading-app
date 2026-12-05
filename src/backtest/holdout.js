/*
 * Holdout lock for backtests. See docs/eval-holdout.md.
 *
 * The final 12 months of data are a locked holdout. Ordinary backtests and tuning runs
 * ("research" reads) may not touch it. Only the single go/no-go run may, with an approval id,
 * and that read is appended to a hash-chained access log so a second look is visible.
 *
 * A third purpose, `forward`, serves the carry paper forward test (docs/go-no-go/forward-test-carry-testnet.md):
 * one call per approval id, only for ranges that start at or after FORWARD_START, and every call, allowed or
 * refused, is logged (outcome and refusal code in the line). It never opens a grant and never reads pre-FORWARD_START
 * data. Refusals that precede the decision (no time, no commit, a log that does not verify) cannot be logged.
 * A forward id must also be listed in the freeze block of the forward-test document (read at call time, see
 * parseForwardFreeze), and no approval id of any purpose may be longer than ID_MAX_LENGTH. Every go/no-go or forward
 * call holds an exclusive lock file around its read of the log, its decision and its append (withLogLock).
 *
 * This is a guard for honest automation inside this repo. It is not a security boundary:
 * anyone can read the CSV files directly.
 *
 * Ranges are [from, to): `from` is inclusive and `to` is exclusive, the same as the data
 * fetcher. All times are UTC. The decision logic is pure; file access is confined to the two
 * helpers readTextOrNull and appendText, and the git lookup to resolveCommitSha.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DEFAULT_EVAL_DIR = path.resolve(__dirname, '..', '..', 'eval');
const DEFAULT_FORWARD_DOC = path.resolve(
  __dirname,
  '..',
  '..',
  'docs',
  'go-no-go',
  'forward-test-carry-testnet.md'
);
const LOCK_SUFFIX = '.lock';
const ID_MAX_LENGTH = 64;
const CONFIG_FILE = 'holdout.json';
const LOG_FILE = 'holdout-access.jsonl';
const GENESIS_PREV = '0'.repeat(64);
const PURPOSES = ['research', 'gonogo', 'forward'];
// The end of the spent holdout: the go/no-go read ended here. A forward read may start here or later.
const FORWARD_START = '2026-12-01T08:00:00.000Z';
const FORWARD_START_MS = Date.parse(FORWARD_START);

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-](0\d|1\d|2[0-3]):[0-5]\d)$/;

class HoldoutError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'HoldoutError';
    this.code = code || 'HOLDOUT';
  }
}

// ------------------------------------------------------------------ file access

function readTextOrNull(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function appendText(filePath, text) {
  fs.appendFileSync(filePath, text, 'utf8');
}

/**
 * Run `work()` while holding an exclusive lock file next to the log (`<log>.lock`, created with O_EXCL).
 * A held lock throws LOG_LOCKED before anything is read or written. The lock is removed in `finally`, after
 * success or error. A stale lock (left by a crash) is never overridden here: see docs/eval-holdout.md.
 */
function withLogLock(logPath, work) {
  const lock = `${logPath}${LOCK_SUFFIX}`;
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw new HoldoutError(
        `The holdout access log is locked (${path.basename(lock)} exists): another read is in progress, or a ` +
          'crash left the lock. Confirm no run is active, then remove the lock file by hand. It is never removed ' +
          'automatically.',
        'LOG_LOCKED'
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
      try {
        fs.unlinkSync(lock);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
  }
}

function resolveCommitSha() {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim();
  } catch (err) {
    throw new HoldoutError('Cannot resolve the git commit SHA of the code for the access log', 'NO_COMMIT');
  }
}

// ------------------------------------------------------------------ time helpers

function calendarDayExists(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** Epoch ms from a Date, a number, or an ISO string that names UTC (date-only, Z or offset). */
function toMs(value, label) {
  let ms;
  if (value instanceof Date) {
    ms = value.getTime();
  } else if (typeof value === 'number') {
    ms = value;
  } else if (typeof value === 'string') {
    const m = DATE_ONLY.exec(value) || ISO_DATE_TIME.exec(value);
    if (!m) {
      throw new HoldoutError(
        `${label} must be an ISO date or date-time that names UTC (date only, Z, or an offset): ${value}`,
        'BAD_TIME'
      );
    }
    if (!calendarDayExists(Number(m[1]), Number(m[2]), Number(m[3]))) {
      throw new HoldoutError(`${label} is not a real calendar date: ${value}`, 'BAD_TIME');
    }
    ms = Date.parse(value);
  } else {
    throw new HoldoutError(`${label} must be a Date, epoch ms or ISO string`, 'BAD_TIME');
  }
  if (!Number.isFinite(ms)) throw new HoldoutError(`${label} is not a valid time: ${value}`, 'BAD_TIME');
  return ms;
}

const toIso = (ms) => new Date(ms).toISOString();

/** The boundary rule: exactly 12 months before the first day of the month of `frozenAt`. */
function expectedHoldoutStart(frozenAt) {
  const ms = toMs(frozenAt, 'frozenAt');
  const d = new Date(ms);
  return toIso(Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), 1));
}

// ------------------------------------------------------------------ config

function parseConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new HoldoutError('holdout config must be a JSON object', 'BAD_CONFIG');
  const holdoutStartMs = toMs(raw.holdoutStart, 'holdoutStart');
  const holdoutEndMs =
    raw.holdoutEnd === null || raw.holdoutEnd === undefined ? null : toMs(raw.holdoutEnd, 'holdoutEnd');
  if (holdoutEndMs !== null && holdoutEndMs <= holdoutStartMs) {
    throw new HoldoutError('holdoutEnd must be after holdoutStart', 'BAD_CONFIG');
  }
  toMs(raw.frozenAt, 'frozenAt');
  return Object.freeze({
    holdoutStart: toIso(holdoutStartMs),
    holdoutEnd: holdoutEndMs === null ? null : toIso(holdoutEndMs),
    frozenAt: String(raw.frozenAt),
    holdoutStartMs,
    holdoutEndMs,
  });
}

/** Fails closed: a missing or unreadable config refuses every read. */
function loadConfig(evalDir = DEFAULT_EVAL_DIR) {
  const text = readTextOrNull(path.join(evalDir, CONFIG_FILE));
  if (text === null) throw new HoldoutError(`Holdout config not found: ${CONFIG_FILE}`, 'NO_CONFIG');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new HoldoutError(`Holdout config is not valid JSON: ${CONFIG_FILE}`, 'BAD_CONFIG');
  }
  return parseConfig(raw);
}

// ------------------------------------------------------------------ ranges

function parseRange({ from, to } = {}) {
  const fromMs = from === null || from === undefined ? -Infinity : toMs(from, 'from');
  const toMsValue = to === null || to === undefined ? Infinity : toMs(to, 'to');
  if (!(fromMs < toMsValue)) throw new HoldoutError('Range is empty or inverted: from must be before to', 'BAD_RANGE');
  return { fromMs, toMs: toMsValue };
}

function overlapsHoldout(range, config) {
  const end = config.holdoutEndMs === null ? Infinity : config.holdoutEndMs;
  return range.fromMs < end && range.toMs > config.holdoutStartMs;
}

/** The part of a range that lies before the holdout, or null when nothing is left. */
function clampToResearch({ from, to } = {}, options = {}) {
  const config = options.config || loadConfig(options.evalDir);
  const range = parseRange({ from, to });
  const clampedTo = Math.min(range.toMs, config.holdoutStartMs);
  if (!(range.fromMs < clampedTo)) return null;
  return { from: range.fromMs === -Infinity ? null : range.fromMs, to: clampedTo };
}

// ------------------------------------------------------------------ access log

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function splitLogLines(text) {
  if (text === null || text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function isIsoOrNull(value) {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
}

function validForwardEntry(entry, counts) {
  if (entry.repeat !== false) return false;
  if (entry.outcome === 'refused') {
    return typeof entry.refusal === 'string' && entry.refusal !== '' && entry.readCount === counts.forward;
  }
  if (entry.outcome !== 'allowed') return false;
  if (entry.refusal !== null || entry.approvalId.trim() === '' || entry.readCount !== counts.forward + 1) return false;
  if (typeof entry.from !== 'string' || typeof entry.to !== 'string') return false;
  return Date.parse(entry.from) >= FORWARD_START_MS && Date.parse(entry.to) > Date.parse(entry.from);
}

/** `counts` holds the go/no-go lines and the allowed forward lines before this one. */
function validateEntry(entry, index, counts) {
  const common =
    entry &&
    typeof entry === 'object' &&
    entry.seq === index + 1 &&
    typeof entry.time === 'string' &&
    Number.isFinite(Date.parse(entry.time)) &&
    typeof entry.approvalId === 'string' &&
    entry.approvalId.length <= ID_MAX_LENGTH &&
    isIsoOrNull(entry.from) &&
    isIsoOrNull(entry.to) &&
    typeof entry.holdoutStart === 'string' &&
    /^[0-9a-f]{40}$/.test(entry.commit) &&
    typeof entry.prev === 'string';
  if (!common) return false;
  if (entry.purpose === 'gonogo') {
    return (
      entry.approvalId.trim() !== '' && entry.readCount === counts.gonogo + 1 && entry.repeat === counts.gonogo > 0
    );
  }
  return entry.purpose === 'forward' && validForwardEntry(entry, counts);
}

/** A line spends its approval id when it is a go/no-go line or an allowed forward line. */
const spendsApproval = (entry) => entry.purpose === 'gonogo' || entry.outcome === 'allowed';

/**
 * Check the log text. Each line must be well formed, `prev` must equal the sha256 of the
 * previous line (all zeros for the first), sequence numbers and counts must follow, and an
 * approval id may appear only once. `expectedPrefix` is an earlier copy of the log (for example
 * the committed version): the current log must start with exactly those lines, which is the
 * only way to see lines removed from the end.
 * Returns { ok, count, head, error }. Pure.
 */
function checkLogText(text, options = {}) {
  const counts = { gonogo: 0, forward: 0 };
  const result = (ok, count, head, error) => ({
    ok,
    count,
    head,
    error: error || null,
    gonogoReads: counts.gonogo,
    forwardReads: counts.forward,
  });
  if (text !== null && text !== '' && !text.endsWith('\n')) {
    return result(false, 0, GENESIS_PREV, 'last line is not newline-terminated');
  }
  const lines = splitLogLines(text);
  let prev = GENESIS_PREV;
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch (err) {
      return result(false, i, prev, `line ${i + 1} is not valid JSON`);
    }
    if (!validateEntry(entry, i, counts)) {
      return result(false, i, prev, `line ${i + 1} is malformed or out of sequence`);
    }
    if (entry.prev !== prev) return result(false, i, prev, `line ${i + 1} does not chain to the line before it`);
    if (spendsApproval(entry)) {
      if (seen.has(entry.approvalId)) return result(false, i, prev, `line ${i + 1} reuses an approval id`);
      seen.add(entry.approvalId);
      if (entry.purpose === 'gonogo') counts.gonogo += 1;
      else counts.forward += 1;
    }
    prev = sha256(lines[i]);
  }
  if (options.expectedPrefix !== undefined && options.expectedPrefix !== null) {
    const expected = splitLogLines(options.expectedPrefix);
    if (expected.length > lines.length) {
      return result(false, lines.length, prev, 'log has fewer lines than the reference copy');
    }
    for (let i = 0; i < expected.length; i++) {
      if (expected[i] !== lines[i]) {
        return result(false, lines.length, prev, `line ${i + 1} differs from the reference copy`);
      }
    }
  }
  return result(true, lines.length, prev, null);
}

function checkLog(options = {}) {
  const logPath = path.join(options.evalDir || DEFAULT_EVAL_DIR, LOG_FILE);
  return checkLogText(readTextOrNull(logPath), { expectedPrefix: options.expectedPrefix });
}

/** True when no line was altered, reordered or removed. */
function verifyLog(options = {}) {
  return checkLog(options).ok;
}

// ------------------------------------------------------------------ decision (pure)

function normalizePurpose(purpose) {
  const value = purpose === undefined || purpose === null ? 'research' : purpose;
  if (!PURPOSES.includes(value)) {
    throw new HoldoutError(`Unknown purpose "${value}": use "research", "gonogo" or "forward"`, 'BAD_PURPOSE');
  }
  return value;
}

function idTooLong(request) {
  return typeof request.approvalId === 'string' && request.approvalId.length > ID_MAX_LENGTH;
}

function assertIdLength(request) {
  if (idTooLong(request)) {
    throw new HoldoutError(
      `An approval id may be at most ${ID_MAX_LENGTH} characters; this one has ${request.approvalId.length}`,
      'ID_TOO_LONG'
    );
  }
}

const FREEZE_START = '<!-- forward-freeze:start -->';
const FREEZE_END = '<!-- forward-freeze:end -->';
const FREEZE_ID_LINE = /^- Forward-read approval id \(O2\): `([A-Za-z0-9][A-Za-z0-9._-]{0,63})`$/;
const FREEZE_COMMIT_LINE = /^- Forward frozen commit: `?[0-9a-f]{40}`?$/;

const indexesOf = (lines, needle) =>
  lines.reduce((acc, line, i) => (line.includes(needle) ? acc.concat(i) : acc), []);

/**
 * Read the approval ids a forward read may use out of the forward-test document's freeze block. Pure; fails closed.
 * Returns { status, ids, message }, where status is `ok`, `unfilled` (the block still says it is not yet filled:
 * every forward call is refused) or `invalid` (the document is missing or the block is not exactly as specified).
 *
 * The block is the text between the two marker lines. Each marker must appear exactly once in the whole document,
 * alone on its line, so a quoted or look-alike marker elsewhere makes the block invalid. Inside the block, an
 * id is listed only by a line that is exactly:
 *   - Forward-read approval id (O2): `<id>`
 * (id: letters, digits, `.`, `_`, `-`; 1 to 64 characters; no trailing space). A filled block needs at least one
 * such line, no repeated id, exactly one line `- Forward frozen commit: <40 hex>` (backticks optional), and no other
 * HTML comment or code fence. Other text, including the owner's-decision line that also names an id, lists nothing.
 */
function parseForwardFreeze(text) {
  const invalid = (message) => ({ status: 'invalid', ids: [], message });
  if (typeof text !== 'string') return invalid('the forward-test document could not be read');
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const starts = indexesOf(lines, 'forward-freeze:start');
  const ends = indexesOf(lines, 'forward-freeze:end');
  if (starts.length !== 1 || ends.length !== 1) {
    return invalid('the freeze block markers must each appear exactly once');
  }
  if (lines[starts[0]] !== FREEZE_START || lines[ends[0]] !== FREEZE_END || starts[0] >= ends[0]) {
    return invalid('the freeze block markers must be alone on their lines, start before end');
  }
  const block = lines.slice(starts[0] + 1, ends[0]);
  if (block.some((line) => /not yet filled/i.test(line))) {
    return { status: 'unfilled', ids: [], message: 'the forward freeze block is not yet filled' };
  }
  if (block.some((line) => line.includes('<!--') || line.includes('-->') || line.trimStart().startsWith('```'))) {
    return invalid('the freeze block holds a comment or code fence');
  }
  const ids = [];
  for (const line of block) {
    const m = FREEZE_ID_LINE.exec(line);
    if (m) ids.push(m[1]);
    else if (/Forward-read approval id/i.test(line)) {
      return invalid('a line names the forward-read approval id in the wrong format');
    }
  }
  if (ids.length === 0) return invalid('the freeze block lists no forward-read approval id');
  if (new Set(ids).size !== ids.length) return invalid('the freeze block lists an approval id twice');
  if (block.filter((line) => FREEZE_COMMIT_LINE.test(line)).length !== 1) {
    return invalid('the freeze block needs exactly one "- Forward frozen commit:" line with a 40-character SHA');
  }
  return { status: 'ok', ids, message: null };
}

function loadForwardFreeze(docPath = DEFAULT_FORWARD_DOC) {
  let text = null;
  try {
    text = readTextOrNull(docPath);
  } catch (err) {
    text = null;
  }
  return parseForwardFreeze(text);
}

/** The first rule a forward read breaks, as { code, message }, or null. Pure. */
function forwardRefusal(request, approvalId, spent, freeze) {
  if (idTooLong(request)) {
    return {
      code: 'ID_TOO_LONG',
      message: `An approval id may be at most ${ID_MAX_LENGTH} characters; this one has ${request.approvalId.length}`,
    };
  }
  if (approvalId === '') return { code: 'NO_APPROVAL', message: 'A forward read needs a non-empty approvalId' };
  if (!freeze || freeze.status === 'invalid') {
    const why = freeze && freeze.message ? `: ${freeze.message}` : '';
    return { code: 'FORWARD_FREEZE_INVALID', message: `The forward freeze block cannot be read${why}` };
  }
  if (freeze.status === 'unfilled') {
    return {
      code: 'FORWARD_NOT_FROZEN',
      message: 'A forward read is refused until the forward freeze block is filled (the test is not frozen yet)',
    };
  }
  if (!freeze.ids.includes(approvalId)) {
    return {
      code: 'APPROVAL_NOT_LISTED',
      message: `Approval id ${approvalId} is not listed in the forward freeze block`,
    };
  }
  let range;
  try {
    range = parseRange(request);
  } catch (err) {
    return { code: err.code || 'BAD_RANGE', message: err.message };
  }
  if (!Number.isFinite(range.fromMs) || !Number.isFinite(range.toMs)) {
    return { code: 'BAD_RANGE', message: 'A forward read must name its whole range: from and to are both required' };
  }
  if (range.fromMs < FORWARD_START_MS) {
    return {
      code: 'FORWARD_TOO_EARLY',
      message: `A forward read may not start before ${FORWARD_START}; this range starts ${toIso(range.fromMs)}`,
    };
  }
  if (spent.has(approvalId)) {
    return {
      code: 'APPROVAL_REUSED',
      message: `Approval id ${approvalId} already authorised a read; a repeat read needs a new approval id`,
    };
  }
  return null;
}

function decideForward(request, config, priorText, context) {
  if (context.now === undefined || context.now === null) {
    throw new HoldoutError('A forward read needs the time passed in (options.now)', 'NO_TIME');
  }
  if (!/^[0-9a-f]{40}$/.test(context.commitSha || '')) {
    throw new HoldoutError('A forward read needs the 40-character git commit SHA of the code', 'NO_COMMIT');
  }
  const check = checkLogText(priorText);
  if (!check.ok) throw new HoldoutError(`Holdout access log does not verify: ${check.error}`, 'LOG_BROKEN');
  const entries = splitLogLines(priorText).map((line) => JSON.parse(line));
  const spent = new Set(entries.filter(spendsApproval).map((entry) => entry.approvalId));
  const approvalId = typeof request.approvalId === 'string' ? request.approvalId.trim() : '';
  const refusal = forwardRefusal(request, approvalId, spent, context.freeze);
  let range = null;
  try {
    range = parseRange(request);
  } catch (err) {
    range = null;
  }
  const seq = entries.length + 1;
  const readCount = check.forwardReads + (refusal === null ? 1 : 0);
  const record = {
    seq,
    time: toIso(toMs(context.now, 'now')),
    approvalId: approvalId.slice(0, ID_MAX_LENGTH),
    purpose: 'forward',
    from: range === null || range.fromMs === -Infinity ? null : toIso(range.fromMs),
    to: range === null || range.toMs === Infinity ? null : toIso(range.toMs),
    holdoutStart: config.holdoutStart,
    commit: context.commitSha,
    readCount,
    repeat: false,
    prev: check.head,
    outcome: refusal === null ? 'allowed' : 'refused',
    refusal: refusal === null ? null : refusal.code,
  };
  if (refusal !== null) {
    const error = new HoldoutError(refusal.message, refusal.code);
    error.record = record;
    throw error;
  }
  return { purpose: 'forward', overlaps: true, repeat: false, readCount, record };
}

/**
 * Decide one read. Returns { purpose, overlaps, repeat, readCount, record }, where `record` is
 * the log entry to append (go/no-go and forward) or null. Throws HoldoutError when the read is refused; a refused
 * forward read carries the line to log in `error.record`.
 * `priorText` is the current log text; `now` and `commitSha` are passed in.
 */
function decideRead(request, config, priorText, context = {}) {
  const purpose = normalizePurpose(request.purpose);
  if (purpose === 'forward') return decideForward(request, config, priorText, context);
  assertIdLength(request);
  const range = parseRange(request);
  const overlaps = overlapsHoldout(range, config);

  if (purpose === 'research') {
    if (overlaps) {
      throw new HoldoutError(
        `Research reads may not touch the holdout (from ${config.holdoutStart}). ` +
          'Use clampToResearch() to keep only the part before it.',
        'HOLDOUT_LOCKED'
      );
    }
    return { purpose, overlaps, repeat: false, readCount: 0, record: null };
  }

  // The go/no-go is finished (issue #358): no go/no-go read may reach the forward window, which only purpose
  // `forward` reads under the id pinned in the forward-test freeze block. Ranges are half-open, so a range that ends
  // exactly at FORWARD_START (as the committed go/no-go read does) stays allowed; an open end is refused.
  if (range.toMs > FORWARD_START_MS) {
    throw new HoldoutError(
      `A go/no-go read may not reach the forward window: it must end at or before ${FORWARD_START} ` +
        '(an open end is refused); a read after it is purpose forward',
      'GONOGO_PAST_FORWARD_START'
    );
  }
  const approvalId = typeof request.approvalId === 'string' ? request.approvalId.trim() : '';
  if (approvalId === '') {
    throw new HoldoutError('A go/no-go read needs a non-empty approvalId from the owner', 'NO_APPROVAL');
  }
  if (context.now === undefined || context.now === null) {
    throw new HoldoutError('A go/no-go read needs the time passed in (options.now)', 'NO_TIME');
  }
  if (!/^[0-9a-f]{40}$/.test(context.commitSha || '')) {
    throw new HoldoutError('A go/no-go read needs the 40-character git commit SHA of the code', 'NO_COMMIT');
  }
  const check = checkLogText(priorText);
  if (!check.ok) {
    throw new HoldoutError(`Holdout access log does not verify: ${check.error}`, 'LOG_BROKEN');
  }
  const lines = splitLogLines(priorText);
  for (const line of lines) {
    const prior = JSON.parse(line);
    if (spendsApproval(prior) && prior.approvalId === approvalId) {
      throw new HoldoutError(
        `Approval id ${approvalId} already authorised a go/no-go read; a repeat read needs a new approval id`,
        'APPROVAL_REUSED'
      );
    }
  }
  const readCount = check.gonogoReads + 1;
  const record = {
    seq: lines.length + 1,
    time: toIso(toMs(context.now, 'now')),
    approvalId,
    purpose,
    from: range.fromMs === -Infinity ? null : toIso(range.fromMs),
    to: range.toMs === Infinity ? null : toIso(range.toMs),
    holdoutStart: config.holdoutStart,
    commit: context.commitSha,
    readCount,
    repeat: readCount > 1,
    prev: check.head,
  };
  return { purpose, overlaps, repeat: record.repeat, readCount, record };
}

// ------------------------------------------------------------------ the open read (go/no-go)

/*
 * The one go/no-go read covers several loads (the bars and funding of each finalist, the baselines). Each loader
 * calls the guard with purpose `research`, which refuses the holdout. So that the read is logged once and every
 * loader inside it still goes through the guard, withGonogoRead() (and withForwardRead(), for the forward read)
 * opens a grant for the exact range of its one
 * logged call: a `research` request on the same eval folder that lies wholly inside that range is allowed while
 * the work runs, and nothing else is. The grant is in memory, ends when the work ends (or throws), and cannot be
 * opened while another is open.
 */
let activeGrant = null;

function grantCovers(request, evalDir) {
  if (path.resolve(evalDir) !== activeGrant.evalDir) return false;
  const range = parseRange(request);
  return (
    Number.isFinite(range.fromMs) &&
    Number.isFinite(range.toMs) &&
    range.fromMs >= activeGrant.fromMs &&
    range.toMs <= activeGrant.toMs
  );
}

/**
 * The one grant machinery, shared by withGonogoRead() and withForwardRead(). `purpose` is forced onto the request,
 * the one logged call is made first (through module.exports, so a spy sees it), and the grant opens only after it
 * was allowed.
 */
async function withReadGrant(purpose, label, request, options, work) {
  if (activeGrant !== null) {
    throw new HoldoutError(`A read grant is already open; there is one read per approval id (${label})`, 'READ_OPEN');
  }
  const evalDir = (options && options.evalDir) || DEFAULT_EVAL_DIR;
  const range = parseRange(request);
  if (!Number.isFinite(range.fromMs) || !Number.isFinite(range.toMs)) {
    throw new HoldoutError(`A ${label} read must name its whole range: from and to are both required`, 'BAD_RANGE');
  }
  const result = module.exports.assertRangeAllowed(Object.assign({}, request, { purpose }), options);
  activeGrant = { evalDir: path.resolve(evalDir), fromMs: range.fromMs, toMs: range.toMs };
  try {
    return await work(result);
  } finally {
    activeGrant = null;
  }
}

/**
 * Make the one go/no-go guard call for `request` (purpose is forced to `gonogo`), then run `work(result)` with a
 * grant for the logged range. The guard call is made first: a refusal (`APPROVAL_REUSED`, `NO_APPROVAL`,
 * `LOG_BROKEN`, ...) throws before `work` starts, so no data is read. Returns what `work` returns.
 */
function withGonogoRead(request, options, work) {
  return withReadGrant('gonogo', 'go/no-go', request, options, work);
}

/**
 * The same for the forward read (purpose is forced to `forward`). The one logged call keeps every forward check
 * (the id pinned in the freeze block, the 64-character cap, the lock, FORWARD_START, no reuse); the grant opens
 * only after it was allowed, for exactly its range, and a refusal throws before `work` starts.
 */
function withForwardRead(request, options, work) {
  return withReadGrant('forward', 'forward', request, options, work);
}

// ------------------------------------------------------------------ public guard

/**
 * Call this before any data read.
 *
 *   assertRangeAllowed({ from, to })                                  // research
 *   assertRangeAllowed({ from, to, purpose: 'gonogo', approvalId }, { now, commitSha? })
 *   assertRangeAllowed({ from, to, purpose: 'forward', approvalId }, { now, commitSha? })
 *
 * Research refuses any overlap with the holdout (HoldoutError). Go/no-go needs an approval id,
 * verifies the log, appends a record and allows the read. Call it once per go/no-go run with
 * the whole range. A repeat read returns `repeat: true` and a count: the caller must surface
 * that in its report.
 *
 * options: { evalDir, now, commitSha, forwardFreezeDoc }. `now` is required for go/no-go and forward;
 * `forwardFreezeDoc` is the path of the forward-test document (default: the committed one; tests pass a temp file).
 * Returns { allowed: true, purpose, repeat, readCount, record }.
 */
function assertRangeAllowed(request = {}, options = {}) {
  const evalDir = options.evalDir || DEFAULT_EVAL_DIR;
  const config = loadConfig(evalDir);
  const purpose = normalizePurpose(request.purpose);
  if (purpose === 'research') {
    assertIdLength(request);
    if (activeGrant !== null && grantCovers(request, evalDir)) {
      return { allowed: true, purpose, repeat: false, readCount: 0, record: null, granted: true };
    }
    const decision = decideRead(request, config, null);
    return { allowed: true, purpose, repeat: decision.repeat, readCount: 0, record: null };
  }
  const logPath = path.join(evalDir, LOG_FILE);
  return withLogLock(logPath, () => {
    const priorText = readTextOrNull(logPath);
    const commitSha = options.commitSha || resolveCommitSha();
    const freeze = purpose === 'forward' ? loadForwardFreeze(options.forwardFreezeDoc) : undefined;
    let decision;
    try {
      decision = decideRead(request, config, priorText, { now: options.now, commitSha, freeze });
    } catch (err) {
      if (err.record) appendText(logPath, `${JSON.stringify(err.record)}\n`);
      throw err;
    }
    appendText(logPath, `${JSON.stringify(decision.record)}\n`);
    return {
      allowed: true,
      purpose,
      repeat: decision.repeat,
      readCount: decision.readCount,
      record: decision.record,
    };
  });
}

module.exports = {
  HoldoutError,
  assertRangeAllowed,
  withGonogoRead,
  withForwardRead,
  clampToResearch,
  verifyLog,
  checkLog,
  checkLogText,
  parseForwardFreeze,
  loadForwardFreeze,
  loadConfig,
  parseConfig,
  decideRead,
  expectedHoldoutStart,
  DEFAULT_EVAL_DIR,
  CONFIG_FILE,
  LOG_FILE,
  GENESIS_PREV,
  FORWARD_START,
  DEFAULT_FORWARD_DOC,
  ID_MAX_LENGTH,
  LOCK_SUFFIX,
};
