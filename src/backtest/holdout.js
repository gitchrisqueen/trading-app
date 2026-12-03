/*
 * Holdout lock for backtests. See docs/eval-holdout.md.
 *
 * The final 12 months of data are a locked holdout. Ordinary backtests and tuning runs
 * ("research" reads) may not touch it. Only the single go/no-go run may, with an approval id,
 * and that read is appended to a hash-chained access log so a second look is visible.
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
const CONFIG_FILE = 'holdout.json';
const LOG_FILE = 'holdout-access.jsonl';
const GENESIS_PREV = '0'.repeat(64);
const PURPOSES = ['research', 'gonogo'];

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

function validateEntry(entry, index) {
  const ok =
    entry &&
    typeof entry === 'object' &&
    entry.seq === index + 1 &&
    typeof entry.time === 'string' &&
    Number.isFinite(Date.parse(entry.time)) &&
    typeof entry.approvalId === 'string' &&
    entry.approvalId.trim() !== '' &&
    entry.purpose === 'gonogo' &&
    isIsoOrNull(entry.from) &&
    isIsoOrNull(entry.to) &&
    typeof entry.holdoutStart === 'string' &&
    /^[0-9a-f]{40}$/.test(entry.commit) &&
    entry.readCount === index + 1 &&
    entry.repeat === index > 0 &&
    typeof entry.prev === 'string';
  return Boolean(ok);
}

/**
 * Check the log text. Each line must be well formed, `prev` must equal the sha256 of the
 * previous line (all zeros for the first), sequence numbers and counts must follow, and an
 * approval id may appear only once. `expectedPrefix` is an earlier copy of the log (for example
 * the committed version): the current log must start with exactly those lines, which is the
 * only way to see lines removed from the end.
 * Returns { ok, count, head, error }. Pure.
 */
function checkLogText(text, options = {}) {
  const result = (ok, count, head, error) => ({ ok, count, head, error: error || null });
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
    if (!validateEntry(entry, i)) return result(false, i, prev, `line ${i + 1} is malformed or out of sequence`);
    if (entry.prev !== prev) return result(false, i, prev, `line ${i + 1} does not chain to the line before it`);
    if (seen.has(entry.approvalId)) return result(false, i, prev, `line ${i + 1} reuses an approval id`);
    seen.add(entry.approvalId);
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
    throw new HoldoutError(`Unknown purpose "${value}": use "research" or "gonogo"`, 'BAD_PURPOSE');
  }
  return value;
}

/**
 * Decide one read. Returns { purpose, overlaps, repeat, readCount, record }, where `record` is
 * the log entry to append (go/no-go only) or null. Throws HoldoutError when the read is refused.
 * `priorText` is the current log text; `now` and `commitSha` are passed in.
 */
function decideRead(request, config, priorText, context = {}) {
  const purpose = normalizePurpose(request.purpose);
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
    if (JSON.parse(line).approvalId === approvalId) {
      throw new HoldoutError(
        `Approval id ${approvalId} already authorised a go/no-go read; a repeat read needs a new approval id`,
        'APPROVAL_REUSED'
      );
    }
  }
  const readCount = lines.length + 1;
  const record = {
    seq: readCount,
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
 * loader inside it still goes through the guard, withGonogoRead() opens a grant for the exact range of its one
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
 * Make the one go/no-go guard call for `request` (purpose is forced to `gonogo`), then run `work(result)` with a
 * grant for the logged range. The guard call is made first: a refusal (`APPROVAL_REUSED`, `NO_APPROVAL`,
 * `LOG_BROKEN`, ...) throws before `work` starts, so no data is read. Returns what `work` returns.
 */
async function withGonogoRead(request, options, work) {
  if (activeGrant !== null) {
    throw new HoldoutError('A go/no-go read is already open; there is one read per approval id', 'READ_OPEN');
  }
  const evalDir = (options && options.evalDir) || DEFAULT_EVAL_DIR;
  const range = parseRange(request);
  if (!Number.isFinite(range.fromMs) || !Number.isFinite(range.toMs)) {
    throw new HoldoutError('A go/no-go read must name its whole range: from and to are both required', 'BAD_RANGE');
  }
  const result = module.exports.assertRangeAllowed(Object.assign({}, request, { purpose: 'gonogo' }), options);
  activeGrant = { evalDir: path.resolve(evalDir), fromMs: range.fromMs, toMs: range.toMs };
  try {
    return await work(result);
  } finally {
    activeGrant = null;
  }
}

// ------------------------------------------------------------------ public guard

/**
 * Call this before any data read.
 *
 *   assertRangeAllowed({ from, to })                                  // research
 *   assertRangeAllowed({ from, to, purpose: 'gonogo', approvalId }, { now, commitSha? })
 *
 * Research refuses any overlap with the holdout (HoldoutError). Go/no-go needs an approval id,
 * verifies the log, appends a record and allows the read. Call it once per go/no-go run with
 * the whole range. A repeat read returns `repeat: true` and a count: the caller must surface
 * that in its report.
 *
 * options: { evalDir, now, commitSha }. `now` is required for go/no-go.
 * Returns { allowed: true, purpose, repeat, readCount, record }.
 */
function assertRangeAllowed(request = {}, options = {}) {
  const evalDir = options.evalDir || DEFAULT_EVAL_DIR;
  const config = loadConfig(evalDir);
  const purpose = normalizePurpose(request.purpose);
  if (purpose === 'research') {
    if (activeGrant !== null && grantCovers(request, evalDir)) {
      return { allowed: true, purpose, repeat: false, readCount: 0, record: null, granted: true };
    }
    const decision = decideRead(request, config, null);
    return { allowed: true, purpose, repeat: decision.repeat, readCount: 0, record: null };
  }
  const logPath = path.join(evalDir, LOG_FILE);
  const priorText = readTextOrNull(logPath);
  const commitSha = options.commitSha || resolveCommitSha();
  const decision = decideRead(request, config, priorText, { now: options.now, commitSha });
  appendText(logPath, `${JSON.stringify(decision.record)}\n`);
  return {
    allowed: true,
    purpose,
    repeat: decision.repeat,
    readCount: decision.readCount,
    record: decision.record,
  };
}

module.exports = {
  HoldoutError,
  assertRangeAllowed,
  withGonogoRead,
  clampToResearch,
  verifyLog,
  checkLog,
  checkLogText,
  loadConfig,
  parseConfig,
  decideRead,
  expectedHoldoutStart,
  DEFAULT_EVAL_DIR,
  CONFIG_FILE,
  LOG_FILE,
  GENESIS_PREV,
};
