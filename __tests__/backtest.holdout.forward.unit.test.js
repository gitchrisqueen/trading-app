'use strict';

// Holdout guard purpose `forward` (carry paper forward test). Synthetic config and log in a temporary folder:
// the real eval/ folder and the real data are never touched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const holdout = require('../src/backtest/holdout');
const status = require('../scripts/eval/holdout-status');

const { HoldoutError, assertRangeAllowed, checkLog, verifyLog, FORWARD_START } = holdout;

const SHA = 'b'.repeat(40);
const NOW = '2026-12-12T10:00:00Z';
const ID = 'ruling-279-2026-12-05';
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// A filled freeze block (the ids these tests use are the ones it lists); the pin itself is tested in
// backtest.holdout.pin-lock.unit.test.js.
const FREEZE_DOC = [
  '# Forward test',
  '<!-- forward-freeze:start -->',
  `- Forward frozen commit: ${'a'.repeat(40)}`,
  ...[ID, 'ruling-next', 'id-2', 'fwd-id', 'shared-id'].map((id) => `- Forward-read approval id (O2): \`${id}\``),
  '<!-- forward-freeze:end -->',
  '',
].join('\n');

let dir;
let docPath;
const logPath = () => path.join(dir, 'holdout-access.jsonl');
const readLog = () => fs.readFileSync(logPath(), 'utf8');
const lines = () => readLog().split('\n').filter(Boolean).map((line) => JSON.parse(line));

const forward = (extra = {}, now = NOW) =>
  assertRangeAllowed(
    { from: '2026-12-01T08:00:00Z', to: '2026-12-12T08:00:00Z', purpose: 'forward', approvalId: ID, ...extra },
    { evalDir: dir, now, commitSha: SHA, forwardFreezeDoc: docPath }
  );
const gonogo = (approvalId) =>
  assertRangeAllowed(
    { from: '2025-12-01', to: '2026-12-01', purpose: 'gonogo', approvalId },
    { evalDir: dir, now: NOW, commitSha: SHA }
  );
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-forward-'));
  fs.writeFileSync(
    path.join(dir, 'holdout.json'),
    JSON.stringify({ holdoutStart: '2025-12-01T00:00:00.000Z', holdoutEnd: null, frozenAt: '2026-12-02' })
  );
  fs.writeFileSync(logPath(), '');
  docPath = path.join(dir, 'forward-test.md');
  fs.writeFileSync(docPath, FREEZE_DOC);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('forward purpose', () => {
  test('the start is 2026-12-01 08:00 UTC, the end of the spent holdout', () => {
    expect(FORWARD_START).toBe('2026-12-01T08:00:00.000Z');
  });

  test('a first call is allowed and logged with purpose forward', () => {
    const res = forward();
    expect(res).toMatchObject({ allowed: true, purpose: 'forward', repeat: false, readCount: 1 });
    const [entry] = lines();
    expect(entry).toMatchObject({
      seq: 1,
      approvalId: ID,
      purpose: 'forward',
      from: '2026-12-01T08:00:00.000Z',
      to: '2026-12-12T08:00:00.000Z',
      commit: SHA,
      outcome: 'allowed',
      refusal: null,
      prev: holdout.GENESIS_PREV,
    });
    expect(verifyLog({ evalDir: dir })).toBe(true);
  });

  test('a range that starts exactly at the start is allowed; one millisecond earlier is refused', () => {
    forward({ from: '2026-12-01T08:00:00.000Z' });
    refusedWith(() => forward({ approvalId: 'id-2', from: '2026-12-01T07:59:59.999Z' }), 'FORWARD_TOO_EARLY');
  });

  test('the same id is refused a second time and the refusal is logged', () => {
    forward();
    refusedWith(() => forward(), 'APPROVAL_REUSED');
    const [first, second] = lines();
    expect(first.outcome).toBe('allowed');
    expect(second).toMatchObject({ purpose: 'forward', outcome: 'refused', refusal: 'APPROVAL_REUSED', seq: 2 });
    expect(second.prev).toBe(sha256(readLog().split('\n')[0]));
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: true, count: 2, forwardReads: 1 });
  });

  test('a refused reuse does not spend the id twice and a new id is allowed after it', () => {
    forward();
    refusedWith(() => forward(), 'APPROVAL_REUSED');
    expect(forward({ approvalId: 'ruling-next' })).toMatchObject({ allowed: true, readCount: 2 });
    expect(verifyLog({ evalDir: dir })).toBe(true);
  });

  test.each([
    ['an early start', { from: '2026-11-30T00:00:00Z' }, 'FORWARD_TOO_EARLY'],
    ['a start inside the spent holdout', { from: '2026-06-01', to: '2026-12-10' }, 'FORWARD_TOO_EARLY'],
    ['a missing from', { from: undefined }, 'BAD_RANGE'],
    ['a missing to', { to: undefined }, 'BAD_RANGE'],
    ['an inverted range', { from: '2026-12-12T08:00:00Z', to: '2026-12-02T08:00:00Z' }, 'BAD_RANGE'],
    ['a time with no zone', { from: '2026-12-02T08:00:00' }, 'BAD_TIME'],
    ['a missing id', { approvalId: undefined }, 'NO_APPROVAL'],
    ['a blank id', { approvalId: '   ' }, 'NO_APPROVAL'],
  ])('%s is refused and logged', (name, extra, code) => {
    refusedWith(() => forward(extra), code);
    const all = lines();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ purpose: 'forward', outcome: 'refused', refusal: code, readCount: 0 });
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: true, forwardReads: 0 });
    // the refusal did not spend the id: the same call, corrected, is the first allowed read
    expect(forward({ approvalId: ID })).toMatchObject({ allowed: true, readCount: 1 });
    expect(verifyLog({ evalDir: dir })).toBe(true);
  });

  test('an early range returns nothing and writes only a refused line', () => {
    refusedWith(() => forward({ from: '2026-01-01' }), 'FORWARD_TOO_EARLY');
    expect(lines().map((l) => l.outcome)).toEqual(['refused']);
  });

  test('an id already spent by a go/no-go read is refused for forward, and the reverse', () => {
    gonogo('shared-id');
    refusedWith(() => forward({ approvalId: 'shared-id' }), 'APPROVAL_REUSED');
    forward({ approvalId: 'fwd-id' });
    refusedWith(() => gonogo('fwd-id'), 'APPROVAL_REUSED');
    expect(verifyLog({ evalDir: dir })).toBe(true);
  });

  test('forward lines do not change how go/no-go reads are counted', () => {
    gonogo('gng-1');
    forward();
    const res = gonogo('gng-2');
    expect(res).toMatchObject({ readCount: 2, repeat: true });
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: true, count: 3, gonogoReads: 2, forwardReads: 1 });
  });

  test('wiring errors throw before anything is logged', () => {
    const base = { from: '2026-12-02', to: '2026-12-03', purpose: 'forward', approvalId: ID };
    refusedWith(() => assertRangeAllowed(base, { evalDir: dir, commitSha: SHA }), 'NO_TIME');
    refusedWith(() => assertRangeAllowed(base, { evalDir: dir, now: NOW, commitSha: 'nope' }), 'NO_COMMIT');
    fs.writeFileSync(logPath(), 'not json\n');
    refusedWith(() => assertRangeAllowed(base, { evalDir: dir, now: NOW, commitSha: SHA }), 'LOG_BROKEN');
    expect(readLog()).toBe('not json\n');
  });

  test('a forward read opens no grant: research reads still refuse the holdout afterwards', () => {
    forward();
    refusedWith(
      () => assertRangeAllowed({ from: '2026-12-02', to: '2026-12-03' }, { evalDir: dir }),
      'HOLDOUT_LOCKED'
    );
  });
});

describe('log verification with forward lines', () => {
  const rewrite = (edit) => {
    const all = lines();
    edit(all);
    fs.writeFileSync(logPath(), `${all.map((l) => JSON.stringify(l)).join('\n')}\n`);
  };

  test('editing an allowed line to an early range breaks the chain', () => {
    forward();
    fs.writeFileSync(logPath(), readLog().replace('2026-12-01T08:00:00.000Z', '2026-11-01T08:00:00.000Z'));
    expect(verifyLog({ evalDir: dir })).toBe(false);
  });

  test('a forged allowed line that starts early fails even with a valid chain', () => {
    forward();
    rewrite((all) => {
      all[0].from = '2026-11-01T00:00:00.000Z';
    });
    expect(checkLog({ evalDir: dir }).ok).toBe(false);
  });

  test('a forged second allowed line that reuses an id fails', () => {
    forward();
    const first = readLog().trimEnd();
    const forged = { ...lines()[0], seq: 2, readCount: 2, prev: sha256(first) };
    fs.appendFileSync(logPath(), `${JSON.stringify(forged)}\n`);
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: false, error: 'line 2 reuses an approval id' });
  });

  test('a line with an unknown outcome or purpose fails', () => {
    forward();
    rewrite((all) => {
      all[0].outcome = 'maybe';
    });
    expect(verifyLog({ evalDir: dir })).toBe(false);
    rewrite((all) => {
      all[0].outcome = 'allowed';
      all[0].purpose = 'other';
    });
    expect(verifyLog({ evalDir: dir })).toBe(false);
  });

  test('malformed refused and allowed lines fail', () => {
    refusedWith(() => forward({ from: '2026-01-01' }), 'FORWARD_TOO_EARLY');
    rewrite((all) => {
      all[0].refusal = '';
    });
    expect(verifyLog({ evalDir: dir })).toBe(false);
    fs.writeFileSync(logPath(), '');
    forward();
    rewrite((all) => {
      all[0].to = null;
    });
    expect(verifyLog({ evalDir: dir })).toBe(false);
    rewrite((all) => {
      all[0].to = '2026-12-12T08:00:00.000Z';
      all[0].refusal = 'X';
    });
    expect(verifyLog({ evalDir: dir })).toBe(false);
  });
});

describe('holdout-status CLI with forward lines', () => {
  test('counts go/no-go reads apart from forward reads', () => {
    gonogo('gng-1');
    forward();
    refusedWith(() => forward(), 'APPROVAL_REUSED');
    const out = [];
    expect(status.run([], (line) => out.push(line), { evalDir: dir })).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('go/no-go reads:      1');
    expect(text).not.toContain('burned');
    expect(text).toContain('forward reads:       1 allowed, 1 refused');
  });
});
