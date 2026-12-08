/*
 * Read guard for CME futures bars (ES, NQ, GC), issue #423. See docs/cme-futures-data.md.
 *
 * Every bar at or after FUTURES_BOUNDARY_MS (2025-12-01 00:00 UTC) is the futures holdout. A read whose range reaches
 * it is refused unless the caller passes an approval id that is listed in the freeze block of the futures
 * pre-registration (docs/go-no-go/preregistration-futures.md). Until that file and a filled block exist, every such
 * read is refused (fail closed). An open-ended range (no `to`) reaches the boundary, so it is refused too.
 *
 * Like the BTC guard this is for honest automation inside the repo, not a security boundary. It does not touch
 * holdout.js and does not log reads; the BTC windows stay as holdout.js defines them.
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
const { ID_MAX_LENGTH } = require('./holdout');
const { loadBarsBehindFuturesGuard } = require('./barstore');

const FUTURES_BOUNDARY_MS = Date.UTC(2025, 11, 1);
const DEFAULT_PREREG_DOC = path.resolve(__dirname, '..', '..', 'docs', 'go-no-go', 'preregistration-futures.md');
const FREEZE_START = '<!-- futures-freeze:start -->';
const FREEZE_END = '<!-- futures-freeze:end -->';
const FREEZE_ID_LINE = /^- Futures-read approval id: `([A-Za-z0-9][A-Za-z0-9._-]{0,63})`$/;
const FREEZE_COMMIT_LINE = /^- Futures frozen commit: `?[0-9a-f]{40}`?$/;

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

function boundMs(value, label) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new FuturesGuardError('RANGE', `Invalid ${label}: ${value}`);
  return ms;
}

/**
 * Throws FuturesGuardError unless the read is allowed. `from` and `to` are as for loadBars (`to` exclusive; a missing
 * `to` means no end). A range that ends at or before the boundary needs nothing. Otherwise the read needs a listed
 * approval id: codes PAST_BOUNDARY (no id), FREEZE_UNREADY (missing, unfilled or invalid document), BAD_APPROVAL.
 */
function assertFuturesRead({ from, to, approvalId } = {}, options = {}) {
  if (from !== undefined && from !== null) boundMs(from, 'from');
  const toMs = to === undefined || to === null ? Infinity : boundMs(to, 'to');
  if (toMs <= FUTURES_BOUNDARY_MS) return;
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
  const freeze = loadFuturesFreeze(options.docPath);
  if (freeze.status !== 'ok') refuse('FREEZE_UNREADY', freeze.message);
  if (!freeze.ids.includes(approvalId)) refuse('BAD_APPROVAL', 'the approval id is not listed in the freeze block');
}

/** loadBars behind the guard. Same options as loadBars, plus `approvalId` and `docPath` (tests). */
function loadFuturesBars({ approvalId, docPath, ...rest } = {}) {
  assertFuturesRead({ from: rest.from, to: rest.to, approvalId }, { docPath });
  return loadBarsBehindFuturesGuard(rest);
}

module.exports = {
  FuturesGuardError,
  FUTURES_BOUNDARY_MS,
  parseFuturesFreeze,
  loadFuturesFreeze,
  assertFuturesRead,
  loadFuturesBars,
};
