'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const holdout = require('../src/backtest/holdout');
const status = require('../scripts/eval/holdout-status');

const {
  HoldoutError, assertRangeAllowed, clampToResearch, verifyLog, checkLog, checkLogText, loadConfig,
  parseConfig, expectedHoldoutStart, GENESIS_PREV,
} = holdout;

const SHA = 'a'.repeat(40);
const NOW = '2026-12-05T10:00:00Z';
const START = '2025-12-01T00:00:00.000Z';
const START_MS = Date.parse(START);
const DAY = 24 * 3600 * 1000;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

let dir;
const logPath = () => path.join(dir, 'holdout-access.jsonl');
const readLog = () => fs.readFileSync(logPath(), 'utf8');
const gonogo = (approvalId, extra = {}) =>
  assertRangeAllowed(
    { from: '2025-12-01', to: '2026-12-01', purpose: 'gonogo', approvalId, ...extra },
    { evalDir: dir, now: NOW, commitSha: SHA }
  );

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-test-'));
  fs.writeFileSync(
    path.join(dir, 'holdout.json'),
    JSON.stringify({ holdoutStart: START, holdoutEnd: null, frozenAt: '2026-12-02' })
  );
  fs.writeFileSync(logPath(), '');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const refused = (fn, code) => {
  let error;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(HoldoutError);
  expect(error.name).toBe('HoldoutError');
  if (code) expect(error.code).toBe(code);
};

describe('committed config', () => {
  const committed = loadConfig();

  test('the boundary is exactly 12 months before the first day of the month it was frozen in', () => {
    expect(committed.holdoutStart).toBe(expectedHoldoutStart(committed.frozenAt));
  });

  test('the boundary is pinned: it is never moved to a later date', () => {
    // Moving this to a later date would expose data that tuning may not see. Do not edit.
    expect(committed.holdoutStartMs).toBeLessThanOrEqual(Date.parse('2025-12-01T00:00:00.000Z'));
  });

  test('a research read that reaches the committed boundary is refused without a grant', () => {
    const newest = new Date(committed.holdoutStartMs + 1);
    refused(() => assertRangeAllowed({ from: '2018-08-14', to: newest }), 'HOLDOUT_LOCKED');
    refused(() => assertRangeAllowed({ from: '2018-08-14' }), 'HOLDOUT_LOCKED');
    expect(assertRangeAllowed({ from: '2018-08-14', to: new Date(committed.holdoutStartMs) }).allowed).toBe(true);
  });

  test('the committed access log verifies', () => {
    expect(verifyLog()).toBe(true);
  });
});

describe('boundary rule', () => {
  test('12 months before the first of the month', () => {
    expect(expectedHoldoutStart('2026-12-02')).toBe('2025-12-01T00:00:00.000Z');
    expect(expectedHoldoutStart('2027-01-31T23:59:59Z')).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('config parsing', () => {
  test('rejects bad shapes', () => {
    refused(() => parseConfig(null), 'BAD_CONFIG');
    refused(() => parseConfig({ holdoutStart: 'nope', frozenAt: '2026-12-02' }), 'BAD_TIME');
    refused(() => parseConfig({ holdoutStart: START, holdoutEnd: START, frozenAt: '2026-12-02' }), 'BAD_CONFIG');
    refused(() => parseConfig({ holdoutStart: START, frozenAt: 'soon' }), 'BAD_TIME');
  });

  test('accepts a closed holdout', () => {
    const cfg = parseConfig({ holdoutStart: START, holdoutEnd: '2026-12-01', frozenAt: '2026-12-02' });
    expect(cfg.holdoutEnd).toBe('2026-12-01T00:00:00.000Z');
  });

  test('a missing or broken config file refuses everything', () => {
    fs.rmSync(path.join(dir, 'holdout.json'));
    refused(() => assertRangeAllowed({ from: '2020-01-01', to: '2020-02-01' }, { evalDir: dir }), 'NO_CONFIG');
    fs.writeFileSync(path.join(dir, 'holdout.json'), '{not json');
    refused(() => loadConfig(dir), 'BAD_CONFIG');
  });
});

describe('research reads', () => {
  const research = (range) => assertRangeAllowed(range, { evalDir: dir });

  test('a range wholly before the boundary is allowed and is the default purpose', () => {
    const res = research({ from: '2018-08-14', to: '2025-06-01' });
    expect(res).toMatchObject({ allowed: true, purpose: 'research', record: null });
    expect(readLog()).toBe('');
  });

  test('any overlap is refused, even one millisecond', () => {
    refused(() => research({ from: '2025-01-01', to: new Date(START_MS + 1) }), 'HOLDOUT_LOCKED');
    refused(() => research({ from: '2025-12-15', to: '2026-01-01' }), 'HOLDOUT_LOCKED');
    refused(() => research({ from: '2030-01-01', to: '2030-02-01' }), 'HOLDOUT_LOCKED');
  });

  test('an open-ended range is refused', () => {
    refused(() => research({ from: '2025-01-01' }), 'HOLDOUT_LOCKED');
    refused(() => research({}), 'HOLDOUT_LOCKED');
  });

  test('UTC boundary day edges: `to` is exclusive and `from` is inclusive', () => {
    expect(research({ from: '2025-11-30', to: '2025-12-01' }).allowed).toBe(true);
    expect(research({ from: '2025-11-30', to: '2025-12-01T00:00:00Z' }).allowed).toBe(true);
    expect(research({ from: START_MS - DAY, to: START_MS }).allowed).toBe(true);
    refused(() => research({ from: '2025-11-30', to: '2025-12-01T00:00:00.001Z' }), 'HOLDOUT_LOCKED');
    refused(() => research({ from: '2025-12-01', to: '2025-12-02' }), 'HOLDOUT_LOCKED');
    refused(() => research({ from: START_MS, to: START_MS + 1 }), 'HOLDOUT_LOCKED');
  });

  test('offsets are converted to UTC before the comparison', () => {
    // 2025-11-30T20:00-05:00 is 2025-12-01T01:00Z, inside the holdout.
    refused(() => research({ from: '2025-11-01', to: '2025-11-30T20:00:00-05:00' }), 'HOLDOUT_LOCKED');
    // 2025-12-01T00:00+02:00 is 2025-11-30T22:00Z, before it.
    expect(research({ from: '2025-11-01', to: '2025-12-01T00:00:00+02:00' }).allowed).toBe(true);
  });

  test('times without a UTC marker are rejected, not read in local time', () => {
    refused(() => research({ from: '2025-01-01T00:00:00', to: '2025-02-01' }), 'BAD_TIME');
    refused(() => research({ from: '2025-02-30', to: '2025-03-05' }), 'BAD_TIME');
    refused(() => research({ from: 'yesterday', to: '2025-03-05' }), 'BAD_TIME');
    refused(() => research({ from: {}, to: '2025-03-05' }), 'BAD_TIME');
    refused(() => research({ from: new Date('nope'), to: '2025-03-05' }), 'BAD_TIME');
  });

  test('empty and inverted ranges are rejected', () => {
    refused(() => research({ from: '2025-02-01', to: '2025-02-01' }), 'BAD_RANGE');
    refused(() => research({ from: '2025-03-01', to: '2025-02-01' }), 'BAD_RANGE');
  });

  test('an unknown purpose is rejected', () => {
    refused(() => research({ from: '2020-01-01', to: '2020-02-01', purpose: 'tuning' }), 'BAD_PURPOSE');
  });

  test('a closed holdout still locks its own window', () => {
    fs.writeFileSync(
      path.join(dir, 'holdout.json'),
      JSON.stringify({ holdoutStart: START, holdoutEnd: '2026-06-01', frozenAt: '2026-12-02' })
    );
    refused(() => research({ from: '2026-05-01', to: '2026-07-01' }), 'HOLDOUT_LOCKED');
    expect(research({ from: '2026-06-01', to: '2026-07-01' }).allowed).toBe(true);
  });
});

describe('go/no-go reads', () => {
  test('refused without an approval id', () => {
    refused(() => gonogo(undefined), 'NO_APPROVAL');
    refused(() => gonogo(''), 'NO_APPROVAL');
    refused(() => gonogo('   '), 'NO_APPROVAL');
    refused(() => gonogo(42), 'NO_APPROVAL');
    expect(readLog()).toBe('');
  });

  test('needs the time passed in and a commit SHA', () => {
    const request = { from: '2025-12-01', to: '2026-12-01', purpose: 'gonogo', approvalId: 'T-1' };
    refused(() => assertRangeAllowed(request, { evalDir: dir, commitSha: SHA }), 'NO_TIME');
    refused(() => assertRangeAllowed(request, { evalDir: dir, now: NOW, commitSha: 'abc' }), 'NO_COMMIT');
    refused(() => assertRangeAllowed(request, { evalDir: dir, now: 'later', commitSha: SHA }), 'BAD_TIME');
    expect(readLog()).toBe('');
  });

  test('with an id it is logged and allowed', () => {
    const res = gonogo('  CU-123 ');
    expect(res).toMatchObject({ allowed: true, purpose: 'gonogo', repeat: false, readCount: 1 });
    const lines = readLog().trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      seq: 1,
      time: '2026-12-05T10:00:00.000Z',
      approvalId: 'CU-123',
      purpose: 'gonogo',
      from: '2025-12-01T00:00:00.000Z',
      to: '2026-12-01T00:00:00.000Z',
      holdoutStart: START,
      commit: SHA,
      readCount: 1,
      repeat: false,
      prev: GENESIS_PREV,
    });
    expect(verifyLog({ evalDir: dir })).toBe(true);
  });

  // Changed on purpose (issue #358): the go/no-go is finished, so an open end, which would reach the forward window,
  // is refused before the log is read or written. An open start is still recorded as null.
  test('an open-ended range is refused; an open start is recorded as null', () => {
    const options = { evalDir: dir, now: new Date(NOW), commitSha: SHA };
    const before = fs.existsSync(logPath()) ? readLog() : null;
    refused(() => assertRangeAllowed({ purpose: 'gonogo', approvalId: 'CU-1' }, options), 'GONOGO_PAST_FORWARD_START');
    expect(fs.existsSync(logPath()) ? readLog() : null).toBe(before);
    const res = assertRangeAllowed({ to: '2026-12-01', purpose: 'gonogo', approvalId: 'CU-1' }, options);
    expect(res.record.from).toBeNull();
    expect(res.record.to).toBe('2026-12-01T00:00:00.000Z');
  });

  test('a go/no-go read may end at FORWARD_START but not one millisecond after (issue #358)', () => {
    const options = { evalDir: dir, now: new Date(NOW), commitSha: SHA };
    const ask = (to, approvalId) =>
      assertRangeAllowed({ from: '2025-11-24T08:00:00Z', to, purpose: 'gonogo', approvalId }, options);
    refused(() => ask('2026-12-01T08:00:00.001Z', 'CU-A'), 'GONOGO_PAST_FORWARD_START');
    refused(() => ask('2027-01-01', 'CU-B'), 'GONOGO_PAST_FORWARD_START');
    expect(ask('2026-12-01T08:00:00Z', 'CU-C').record.to).toBe('2026-12-01T08:00:00.000Z');
    expect(readLog().trimEnd().split('\n')).toHaveLength(1);
    expect(verifyLog({ evalDir: dir })).toBe(true);
  });

  test('a repeat read needs a new id, is flagged repeat, and carries a count', () => {
    gonogo('CU-1');
    refused(() => gonogo('CU-1'), 'APPROVAL_REUSED');
    const second = gonogo('CU-2');
    expect(second).toMatchObject({ repeat: true, readCount: 2 });
    expect(second.record.prev).toBe(sha256(readLog().split('\n')[0]));
    const third = gonogo('CU-3');
    expect(third).toMatchObject({ repeat: true, readCount: 3 });
    expect(readLog().trimEnd().split('\n')).toHaveLength(3);
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: true, count: 3 });
  });

  test('refused when the log does not verify', () => {
    gonogo('CU-1');
    gonogo('CU-2');
    fs.writeFileSync(logPath(), readLog().replace('CU-1', 'CU-9'));
    const before = readLog();
    refused(() => gonogo('CU-3'), 'LOG_BROKEN');
    expect(readLog()).toBe(before);
  });

  test('uses the git commit of the code when none is passed', () => {
    const res = assertRangeAllowed(
      { from: '2025-12-01', to: '2026-12-01', purpose: 'gonogo', approvalId: 'CU-1' },
      { evalDir: dir, now: NOW }
    );
    expect(res.record.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('verifyLog', () => {
  const three = () => {
    gonogo('CU-1');
    gonogo('CU-2');
    gonogo('CU-3');
    return readLog().trimEnd().split('\n');
  };

  test('an empty or missing log verifies', () => {
    expect(verifyLog({ evalDir: dir })).toBe(true);
    fs.rmSync(logPath());
    expect(checkLog({ evalDir: dir })).toMatchObject({ ok: true, count: 0, head: GENESIS_PREV });
  });

  test('an altered line fails', () => {
    const lines = three();
    lines[0] = lines[0].replace('CU-1', 'CU-X');
    fs.writeFileSync(logPath(), `${lines.join('\n')}\n`);
    const check = checkLog({ evalDir: dir });
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/line 2 does not chain/);
  });

  test('a removed line from the start or middle fails', () => {
    const lines = three();
    fs.writeFileSync(logPath(), `${lines.slice(1).join('\n')}\n`);
    expect(verifyLog({ evalDir: dir })).toBe(false);
    fs.writeFileSync(logPath(), `${[lines[0], lines[2]].join('\n')}\n`);
    expect(verifyLog({ evalDir: dir })).toBe(false);
  });

  test('reordered lines fail', () => {
    const lines = three();
    fs.writeFileSync(logPath(), `${[lines[1], lines[0], lines[2]].join('\n')}\n`);
    expect(verifyLog({ evalDir: dir })).toBe(false);
  });

  test('a truncated last line fails', () => {
    const text = (three(), readLog());
    fs.writeFileSync(logPath(), text.slice(0, text.length - 20));
    expect(verifyLog({ evalDir: dir })).toBe(false);
    fs.writeFileSync(logPath(), text.slice(0, text.length - 1));
    expect(checkLog({ evalDir: dir }).error).toMatch(/newline-terminated/);
  });

  test('lines removed from the end are caught against a reference copy', () => {
    const lines = three();
    const full = `${lines.join('\n')}\n`;
    fs.writeFileSync(logPath(), `${lines.slice(0, 2).join('\n')}\n`);
    expect(verifyLog({ evalDir: dir })).toBe(true); // the chain alone cannot see a tail cut
    expect(verifyLog({ evalDir: dir, expectedPrefix: full })).toBe(false);
    fs.writeFileSync(logPath(), full);
    expect(verifyLog({ evalDir: dir, expectedPrefix: `${lines.slice(0, 2).join('\n')}\n` })).toBe(true);
    expect(verifyLog({ evalDir: dir, expectedPrefix: '' })).toBe(true);
  });

  test('a changed line fails against a reference copy', () => {
    const lines = three();
    const edited = lines[2].replace('CU-3', 'CU-4');
    fs.writeFileSync(logPath(), `${[lines[0], lines[1], edited].join('\n')}\n`);
    expect(verifyLog({ evalDir: dir })).toBe(true);
    expect(checkLog({ evalDir: dir, expectedPrefix: `${lines.join('\n')}\n` }).error).toMatch(/line 3 differs/);
  });

  test('malformed content fails', () => {
    expect(checkLogText('not json\n').ok).toBe(false);
    expect(checkLogText('\n').ok).toBe(false);
    expect(checkLogText('{"seq":1}\n').ok).toBe(false);
    expect(checkLogText('[]\n').ok).toBe(false);
  });

  test('a reused approval id fails', () => {
    const lines = three();
    const forged = JSON.parse(lines[2]);
    forged.approvalId = 'CU-1';
    expect(checkLogText(`${[lines[0], lines[1], JSON.stringify(forged)].join('\n')}\n`).error).toMatch(/reuses/);
  });

  test('inconsistent counts fail', () => {
    const lines = three();
    const forged = JSON.parse(lines[1]);
    forged.repeat = false;
    expect(checkLogText(`${[lines[0], JSON.stringify(forged)].join('\n')}\n`).ok).toBe(false);
  });
});

describe('clampToResearch', () => {
  const clamp = (range) => clampToResearch(range, { evalDir: dir });

  test('a range wholly before the holdout is unchanged', () => {
    expect(clamp({ from: '2020-01-01', to: '2021-01-01' })).toEqual({
      from: Date.parse('2020-01-01'),
      to: Date.parse('2021-01-01'),
    });
  });

  test('a range crossing the boundary is cut at it', () => {
    expect(clamp({ from: '2025-06-01', to: '2026-06-01' })).toEqual({
      from: Date.parse('2025-06-01'),
      to: START_MS,
    });
  });

  test('an open end is cut at the boundary and an open start stays open', () => {
    expect(clamp({ from: '2025-06-01' })).toEqual({ from: Date.parse('2025-06-01'), to: START_MS });
    expect(clamp({ to: '2020-01-01' })).toEqual({ from: null, to: Date.parse('2020-01-01') });
  });

  test('a range wholly inside or after the holdout leaves nothing', () => {
    expect(clamp({ from: '2025-12-01', to: '2026-01-01' })).toBeNull();
    expect(clamp({ from: '2026-03-01', to: '2026-04-01' })).toBeNull();
    expect(clamp({ from: '2025-12-01' })).toBeNull();
  });

  test('a range ending exactly at the boundary is unchanged, and its result passes the guard', () => {
    const out = clamp({ from: '2025-11-01', to: START });
    expect(out.to).toBe(START_MS);
    expect(assertRangeAllowed(out, { evalDir: dir }).allowed).toBe(true);
  });

  test('uses the committed config by default and rejects bad ranges', () => {
    expect(clampToResearch({ from: '2018-08-14', to: '2030-01-01' }).to).toBe(loadConfig().holdoutStartMs);
    refused(() => clamp({ from: '2025-03-01', to: '2025-02-01' }), 'BAD_RANGE');
  });

  test('accepts a parsed config', () => {
    const config = parseConfig({ holdoutStart: '2024-01-01', frozenAt: '2025-01-15' });
    expect(clampToResearch({ from: '2023-01-01', to: '2025-01-01' }, { config })).toEqual({
      from: Date.parse('2023-01-01'),
      to: Date.parse('2024-01-01'),
    });
  });
});

describe('holdout-status CLI', () => {
  const runCli = (argv = []) => {
    const lines = [];
    const code = status.run(argv, (line) => lines.push(line), { evalDir: dir });
    return { code, text: lines.join('\n') };
  };

  test('prints the boundary and exits 0 when the log verifies', () => {
    gonogo('CU-1');
    const { code, text } = runCli();
    expect(code).toBe(0);
    expect(text).toContain(`holdout start (UTC): ${START}`);
    expect(text).toContain('open-ended');
    expect(text).toContain('access log verifies: yes');
    expect(text).toContain('go/no-go reads:      1');
    expect(text).not.toContain('burned');
  });

  test('says the holdout is burned after a repeat read', () => {
    gonogo('CU-1');
    gonogo('CU-2');
    expect(runCli().text).toContain('repeat reads: the holdout is burned');
  });

  test('exits 1 when the log does not verify', () => {
    gonogo('CU-1');
    gonogo('CU-2');
    fs.writeFileSync(logPath(), readLog().replace('CU-1', 'CU-X'));
    const { code, text } = runCli();
    expect(code).toBe(1);
    expect(text).toContain('access log verifies: NO');
  });

  test('rejects unknown arguments and unsafe refs', () => {
    expect(() => runCli(['--bogus'])).toThrow(/Unexpected argument/);
    expect(() => runCli(['--against', '--output=x'])).toThrow(/Invalid git ref/);
    expect(() => runCli(['--against', 'no-such-ref-xyz'])).toThrow(/Cannot read/);
  });

  test('prints a closed holdout end', () => {
    fs.writeFileSync(
      path.join(dir, 'holdout.json'),
      JSON.stringify({ holdoutStart: START, holdoutEnd: '2026-12-01', frozenAt: '2026-12-02' })
    );
    expect(runCli().text).toContain('holdout end (UTC):   2026-12-01T00:00:00.000Z');
  });
});
