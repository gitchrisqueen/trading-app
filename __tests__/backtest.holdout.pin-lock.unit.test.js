'use strict';

// Holdout guard: the forward approval id is pinned to the freeze block of the forward-test document, every
// approval id is capped at 64 characters, and appends to the access log take an exclusive lock.
// Synthetic config, log and document in a temporary folder: the real eval/ folder and data are never touched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const holdout = require('../src/backtest/holdout');

const {
  HoldoutError,
  assertRangeAllowed,
  checkLog,
  checkLogText,
  verifyLog,
  parseForwardFreeze,
  DEFAULT_FORWARD_DOC,
  ID_MAX_LENGTH,
  LOCK_SUFFIX,
} = holdout;

const SHA = 'c'.repeat(40);
const COMMIT_LINE = `- Forward frozen commit: ${'d'.repeat(40)}`;
const NOW = '2026-12-12T10:00:00Z';
const ID = 'ruling-279-2026-12-05';
const idLine = (id) => `- Forward-read approval id (O2): \`${id}\``;
const START = '<!-- forward-freeze:start -->';
const END = '<!-- forward-freeze:end -->';
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// A document whose freeze block holds `blockLines`; `before` and `after` are text outside the markers.
const doc = (blockLines, before = [], after = []) =>
  [...before, START, ...blockLines, END, ...after, ''].join('\n');
const FILLED = [COMMIT_LINE, idLine(ID)];

let dir;
let docPath;
const logPath = () => path.join(dir, 'holdout-access.jsonl');
const lockPath = () => `${logPath()}${LOCK_SUFFIX}`;
const readLog = () => fs.readFileSync(logPath(), 'utf8');
const lines = () => readLog().split('\n').filter(Boolean).map((line) => JSON.parse(line));
const setDoc = (text) => fs.writeFileSync(docPath, text);

const forward = (extra = {}, options = {}) =>
  assertRangeAllowed(
    { from: '2026-12-01T08:00:00Z', to: '2026-12-12T08:00:00Z', purpose: 'forward', approvalId: ID, ...extra },
    { evalDir: dir, now: NOW, commitSha: SHA, forwardFreezeDoc: docPath, ...options }
  );
const gonogo = (approvalId) =>
  assertRangeAllowed(
    { from: '2025-12-01', to: '2026-12-01', purpose: 'gonogo', approvalId },
    { evalDir: dir, now: NOW, commitSha: SHA }
  );
const research = (approvalId) =>
  assertRangeAllowed({ from: '2024-01-01', to: '2025-01-01', approvalId }, { evalDir: dir });
const refusedWith = (fn, code) => {
  let error;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(HoldoutError);
  expect(error.code).toBe(code);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-pin-lock-'));
  fs.writeFileSync(
    path.join(dir, 'holdout.json'),
    JSON.stringify({ holdoutStart: '2025-12-01T00:00:00.000Z', holdoutEnd: null, frozenAt: '2026-12-02' })
  );
  fs.writeFileSync(logPath(), '');
  docPath = path.join(dir, 'forward-test.md');
  setDoc(doc(FILLED));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the forward approval id is pinned to the freeze block', () => {
  test('an unlisted id is refused with a named error, logged, and does not spend anything', () => {
    refusedWith(() => forward({ approvalId: 'ruling-other' }), 'APPROVAL_NOT_LISTED');
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({
      purpose: 'forward',
      outcome: 'refused',
      refusal: 'APPROVAL_NOT_LISTED',
      approvalId: 'ruling-other',
      readCount: 0,
    });
    expect(verifyLog({ evalDir: dir })).toBe(true);
    expect(forward()).toMatchObject({ allowed: true, readCount: 1 });
  });

  test('the listed id is allowed once, then refused as reused', () => {
    expect(forward()).toMatchObject({ allowed: true, readCount: 1 });
    refusedWith(() => forward(), 'APPROVAL_REUSED');
    expect(lines().map((l) => l.outcome)).toEqual(['allowed', 'refused']);
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: true, count: 2, forwardReads: 1 });
  });

  test('a new id needs only a new line in the document, not a code change', () => {
    refusedWith(() => forward({ approvalId: 'attempt-2' }), 'APPROVAL_NOT_LISTED');
    setDoc(doc([COMMIT_LINE, idLine(ID), idLine('attempt-2')]));
    expect(forward({ approvalId: 'attempt-2' })).toMatchObject({ allowed: true });
  });

  test('the document is read at each call: removing a listing refuses the id again', () => {
    setDoc(doc([COMMIT_LINE, idLine('someone-else')]));
    refusedWith(() => forward(), 'APPROVAL_NOT_LISTED');
  });

  test('a case variant, a suffix or a truncation of the listed id is not the listed id', () => {
    refusedWith(() => forward({ approvalId: ID.toUpperCase() }), 'APPROVAL_NOT_LISTED');
    refusedWith(() => forward({ approvalId: `${ID}x` }), 'APPROVAL_NOT_LISTED');
    refusedWith(() => forward({ approvalId: ID.slice(0, -1) }), 'APPROVAL_NOT_LISTED');
  });

  test('an unfilled block refuses every forward call, even for the id the template names', () => {
    const unfilled = [
      '**FORWARD FREEZE BLOCK: not yet filled.**',
      '',
      '- Owner\'s decision under O1: paper test, approval id `' + ID + '`',
      '- Forward frozen commit:',
      idLine(ID),
    ];
    setDoc(doc(unfilled));
    refusedWith(() => forward(), 'FORWARD_NOT_FROZEN');
    refusedWith(() => forward({ approvalId: 'anything' }), 'FORWARD_NOT_FROZEN');
    expect(lines().map((l) => l.refusal)).toEqual(['FORWARD_NOT_FROZEN', 'FORWARD_NOT_FROZEN']);
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: true, forwardReads: 0 });
  });

  test('the block still says not yet filled even if a complete-looking listing is left in it', () => {
    setDoc(doc(['**FORWARD FREEZE BLOCK: not yet filled.**', ...FILLED]));
    refusedWith(() => forward(), 'FORWARD_NOT_FROZEN');
  });

  test('the default document is the committed one, and an unlisted id is refused against it', () => {
    expect(path.relative(path.resolve(__dirname, '..'), DEFAULT_FORWARD_DOC)).toBe(
      path.join('docs', 'go-no-go', 'forward-test-carry-testnet.md')
    );
    let error;
    try {
      forward({ approvalId: 'not-a-listed-id' }, { forwardFreezeDoc: undefined });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(HoldoutError);
    expect(['FORWARD_NOT_FROZEN', 'FORWARD_FREEZE_INVALID', 'APPROVAL_NOT_LISTED']).toContain(error.code);
  });

  test('a missing document refuses with a named error', () => {
    refusedWith(() => forward({}, { forwardFreezeDoc: path.join(dir, 'nope.md') }), 'FORWARD_FREEZE_INVALID');
    refusedWith(() => forward({}, { forwardFreezeDoc: dir }), 'FORWARD_FREEZE_INVALID');
  });

  test('the pin and the unfilled rule apply before the range is checked, and never to go/no-go', () => {
    refusedWith(() => forward({ approvalId: 'zzz', from: '2020-01-01' }), 'APPROVAL_NOT_LISTED');
    expect(gonogo('gng-1')).toMatchObject({ allowed: true, readCount: 1 });
  });
});

describe('the freeze block is parsed strictly', () => {
  const status = (text) => parseForwardFreeze(text).status;
  const ids = (text) => parseForwardFreeze(text).ids;

  test('a filled block lists its ids; backticks around the commit are optional', () => {
    expect(parseForwardFreeze(doc(FILLED))).toMatchObject({ status: 'ok', ids: [ID] });
    expect(ids(doc([`- Forward frozen commit: \`${'a'.repeat(40)}\``, idLine('a.b_c-1')]))).toEqual(['a.b_c-1']);
    expect(ids(doc(FILLED).replace(/\n/g, '\r\n'))).toEqual([ID]);
    expect(ids(doc([...FILLED, `- Owner's decision under O1: approval id \`other\``]))).toEqual([ID]);
  });

  test('a look-alike line outside the markers lists nothing', () => {
    const before = ['# Forward test', idLine('outside-before')];
    const after = [idLine('outside-after'), `Owner's decision: approval id \`outside-prose\``];
    expect(ids(doc(FILLED, before, after))).toEqual([ID]);
    expect(status(doc([COMMIT_LINE], before, after))).toBe('invalid');
  });

  test('a quoted or repeated marker anywhere makes the block invalid', () => {
    expect(status(doc(FILLED, ['Use `<!-- forward-freeze:start -->` and the end marker.']))).toBe('invalid');
    expect(status(doc(FILLED, ['```', START, idLine('fake'), END, '```']))).toBe('invalid');
    expect(status(doc(FILLED, [], [START, idLine('fake'), END]))).toBe('invalid');
    expect(status(doc(FILLED).replace(START, `${START} extra`))).toBe('invalid');
    expect(status(doc(FILLED).replace(START, ` ${START}`))).toBe('invalid');
    expect(status(`${END}\n${FILLED.join('\n')}\n${START}\n`)).toBe('invalid');
    expect(status(`${START}\n${FILLED.join('\n')}\n`)).toBe('invalid');
    expect(status('')).toBe('invalid');
    expect(status(null)).toBe('invalid');
  });

  test('a line in another shape is invalid, not ignored', () => {
    const bad = [
      `- Forward-read approval id: \`${ID}\``,
      `  - Forward-read approval id (O2): \`${ID}\``,
      `- Forward-read approval id (O2): ${ID}`,
      `- Forward-read approval id (O2): \`${ID}\` `,
      `- forward-read approval id (O2): \`${ID}\``,
      `- Forward-read approval id (O2): \`${ID} other\``,
      `- Forward-read approval id (O2): \`\``,
      idLine('x'.repeat(65)),
      idLine('-leading-dash'),
    ];
    for (const line of bad) expect(status(doc([COMMIT_LINE, line]))).toBe('invalid');
    expect(ids(doc([COMMIT_LINE, idLine('x'.repeat(64))]))).toEqual(['x'.repeat(64)]);
  });

  test('a hidden listing inside a comment or a code fence is invalid', () => {
    expect(status(doc([...FILLED, '<!--', idLine('hidden'), '-->']))).toBe('invalid');
    expect(status(doc([...FILLED, '```', idLine('fenced'), '```']))).toBe('invalid');
    expect(status(doc([...FILLED, '<!-- one line -->']))).toBe('invalid');
  });

  test('a repeated id, no id, or no frozen commit is invalid', () => {
    expect(status(doc([COMMIT_LINE, idLine(ID), idLine(ID)]))).toBe('invalid');
    expect(status(doc([COMMIT_LINE]))).toBe('invalid');
    expect(status(doc([idLine(ID)]))).toBe('invalid');
    expect(status(doc([idLine(ID), '- Forward frozen commit:']))).toBe('invalid');
    expect(status(doc([idLine(ID), `- Forward frozen commit: ${'a'.repeat(39)}`]))).toBe('invalid');
    expect(status(doc([idLine(ID), COMMIT_LINE, COMMIT_LINE]))).toBe('invalid');
  });
});

describe('the id length cap', () => {
  const long = 'x'.repeat(ID_MAX_LENGTH + 1);

  test('the cap is 64', () => {
    expect(ID_MAX_LENGTH).toBe(64);
  });

  test('a 65-character id is refused for research, go/no-go and forward', () => {
    refusedWith(() => research(long), 'ID_TOO_LONG');
    refusedWith(() => gonogo(long), 'ID_TOO_LONG');
    refusedWith(() => forward({ approvalId: long }), 'ID_TOO_LONG');
    refusedWith(() => forward({ approvalId: ` ${'x'.repeat(64)}` }), 'ID_TOO_LONG');
  });

  test('a refused long forward id is logged with its first 64 characters only, and the log verifies', () => {
    refusedWith(() => forward({ approvalId: long }), 'ID_TOO_LONG');
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ outcome: 'refused', refusal: 'ID_TOO_LONG', approvalId: 'x'.repeat(64) });
    expect(verifyLog({ evalDir: dir })).toBe(true);
    expect(forward()).toMatchObject({ allowed: true });
  });

  test('a go/no-go refusal for length writes nothing and a 64-character id is allowed', () => {
    refusedWith(() => gonogo(long), 'ID_TOO_LONG');
    expect(readLog()).toBe('');
    expect(gonogo('y'.repeat(64))).toMatchObject({ allowed: true });
    expect(verifyLog({ evalDir: dir })).toBe(true);
  });

  test('research without an id is unchanged', () => {
    expect(research(undefined)).toMatchObject({ allowed: true, purpose: 'research' });
    expect(research('short')).toMatchObject({ allowed: true });
  });

  test('a forged log line with an id longer than 64 characters fails verification', () => {
    gonogo('gng-1');
    const forged = { ...lines()[0], approvalId: long };
    fs.writeFileSync(logPath(), `${JSON.stringify(forged)}\n`);
    expect(checkLogText(readLog()).ok).toBe(false);
  });

  test('no approval id already committed in the real access log is longer than 64 characters', () => {
    const real = fs.readFileSync(path.join(holdout.DEFAULT_EVAL_DIR, holdout.LOG_FILE), 'utf8');
    const entries = real.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry.approvalId.length).toBeLessThanOrEqual(ID_MAX_LENGTH);
    expect(checkLogText(real).ok).toBe(true);
  });
});

describe('the exclusive lock on append', () => {
  test('the lock file is named after the log', () => {
    expect(lockPath()).toBe(path.join(dir, 'holdout-access.jsonl.lock'));
  });

  test('a held lock refuses go/no-go and forward, leaves the log byte-identical, and keeps the lock', () => {
    gonogo('gng-1');
    const before = readLog();
    fs.writeFileSync(lockPath(), 'held');
    refusedWith(() => gonogo('gng-2'), 'LOG_LOCKED');
    refusedWith(() => forward(), 'LOG_LOCKED');
    refusedWith(() => forward({ approvalId: 'unlisted' }), 'LOG_LOCKED');
    expect(readLog()).toBe(before);
    expect(fs.readFileSync(lockPath(), 'utf8')).toBe('held');
  });

  test('the error names the manual removal; once the lock is removed by hand the call succeeds', () => {
    fs.writeFileSync(lockPath(), '');
    let error;
    try {
      forward();
    } catch (err) {
      error = err;
    }
    expect(error.message).toMatch(/remove the lock file by hand/);
    fs.unlinkSync(lockPath());
    expect(forward()).toMatchObject({ allowed: true });
  });

  test('research reads take no lock', () => {
    fs.writeFileSync(lockPath(), '');
    expect(research(undefined)).toMatchObject({ allowed: true });
  });

  test('the lock is removed after a success', () => {
    gonogo('gng-1');
    expect(fs.existsSync(lockPath())).toBe(false);
    forward();
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  test('the lock is removed after a logged refusal and after an error', () => {
    refusedWith(() => forward({ approvalId: 'unlisted' }), 'APPROVAL_NOT_LISTED');
    expect(fs.existsSync(lockPath())).toBe(false);
    refusedWith(() => gonogo(''), 'NO_APPROVAL');
    expect(fs.existsSync(lockPath())).toBe(false);
    fs.writeFileSync(logPath(), 'not json\n');
    refusedWith(() => gonogo('gng-1'), 'LOG_BROKEN');
    expect(fs.existsSync(lockPath())).toBe(false);
    refusedWith(() => forward(), 'LOG_BROKEN');
    expect(fs.existsSync(lockPath())).toBe(false);
    expect(readLog()).toBe('not json\n');
  });

  test('the lock is removed when the append itself fails', () => {
    fs.rmSync(logPath());
    fs.mkdirSync(logPath());
    expect(() => gonogo('gng-1')).toThrow();
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  test('a mix of calls keeps the chain valid', () => {
    gonogo('gng-1');
    forward();
    refusedWith(() => forward(), 'APPROVAL_REUSED');
    refusedWith(() => forward({ approvalId: 'unlisted' }), 'APPROVAL_NOT_LISTED');
    refusedWith(() => gonogo('x'.repeat(65)), 'ID_TOO_LONG');
    const all = readLog().split('\n').filter(Boolean);
    expect(all).toHaveLength(4);
    expect(JSON.parse(all[3]).prev).toBe(sha256(all[2]));
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: true, count: 4, gonogoReads: 1, forwardReads: 1 });
  });
});
