/*
 * Unit tests for src/backtest/futuresguard.js (issue #423). Synthetic fixtures only; no network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const guard = require('../src/backtest/futuresguard');

const BAR_HEADER = 'time_ms,open,high,low,close,volume';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'futures-guard-test-'));
}

describe('futures read guard', () => {
  const FREEZE = (body) => `# Futures\n<!-- futures-freeze:start -->\n${body}\n<!-- futures-freeze:end -->\n`;
  const SHA = 'a'.repeat(40);
  const GOOD = FREEZE(`- Futures-read approval id: \`fut-go-1\`\n- Futures frozen commit: \`${SHA}\``);
  const B = guard.FUTURES_BOUNDARY_MS;

  function setup(docText) {
    const dir = tmp();
    const docPath = path.join(dir, 'prereg.md');
    if (docText !== null) fs.writeFileSync(docPath, docText);
    const rows = [B - 120000, B - 60000, B, B + 60000].map((t) => `${t},1,2,0.5,1.5,4`);
    const csv = `${BAR_HEADER}\n${rows.join('\n')}\n`;
    fs.writeFileSync(path.join(dir, 'bars.csv'), csv);
    const sha = crypto.createHash('sha256').update(csv).digest('hex');
    const entry = { rows: 4, sha256: sha, from_ms: B - 120000, to_ms: B + 60000 };
    const manifest = { resolution: '1', files: { 'bars.csv': entry } };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    return { docPath, manifestPath: path.join(dir, 'manifest.json') };
  }
  const code = (fn) => {
    try {
      fn();
    } catch (err) {
      return err.code;
    }
    return 'allowed';
  };

  test('the boundary is 2025-12-01 00:00 UTC', () => {
    expect(new Date(B).toISOString()).toBe('2025-12-01T00:00:00.000Z');
  });

  test('a range that ends at the boundary is allowed with no id and no document', () => {
    const { manifestPath, docPath } = setup(null);
    const bars = guard.loadFuturesBars({ manifestPath, docPath, from: B - 120000, to: B });
    expect(bars.length).toBe(2);
    expect(code(() => guard.assertFuturesRead({ to: '2025-12-01T00:00:00Z' }))).toBe('allowed');
  });

  test('a range one millisecond past the boundary, or open-ended, is refused without an id', () => {
    const { manifestPath, docPath } = setup(GOOD);
    expect(code(() => guard.loadFuturesBars({ manifestPath, docPath, to: B + 1 }))).toBe('PAST_BOUNDARY');
    expect(code(() => guard.loadFuturesBars({ manifestPath, docPath }))).toBe('PAST_BOUNDARY');
    expect(code(() => guard.loadFuturesBars({ manifestPath, docPath, from: B, to: B + 60001, approvalId: '' })))
      .toBe('PAST_BOUNDARY');
  });

  test('a wrong, over-long or non-string id is refused', () => {
    const { manifestPath, docPath } = setup(GOOD);
    expect(code(() => guard.loadFuturesBars({ manifestPath, docPath, approvalId: 'nope' }))).toBe('BAD_APPROVAL');
    const long = 'x'.repeat(65);
    expect(code(() => guard.loadFuturesBars({ manifestPath, docPath, approvalId: long }))).toBe('BAD_APPROVAL');
    expect(code(() => guard.loadFuturesBars({ manifestPath, docPath, approvalId: 7 }))).toBe('BAD_APPROVAL');
  });

  test('the right id from the freeze block opens the read', () => {
    const { manifestPath, docPath } = setup(GOOD);
    const bars = guard.loadFuturesBars({ manifestPath, docPath, approvalId: 'fut-go-1' });
    expect(bars.length).toBe(4);
    expect(bars.time[3]).toBe(B + 60000);
  });

  test('a missing document refuses every read past the boundary, even with an id', () => {
    const { manifestPath, docPath } = setup(null);
    expect(code(() => guard.loadFuturesBars({ manifestPath, docPath, approvalId: 'fut-go-1' }))).toBe('FREEZE_UNREADY');
  });

  test('the default document path does not exist yet, so the default read is refused', () => {
    expect(code(() => guard.assertFuturesRead({ to: B + 1, approvalId: 'fut-go-1' }))).toBe('FREEZE_UNREADY');
  });

  test('an unfilled or invalid freeze block refuses', () => {
    const cases = [
      FREEZE('Not yet filled.'),
      'no markers at all',
      `${GOOD}${GOOD}`,
      GOOD.replace('<!-- futures-freeze:start -->', '  <!-- futures-freeze:start -->'),
      `<!-- futures-freeze:end -->\n- x\n<!-- futures-freeze:start -->\n`,
      FREEZE(`- Futures frozen commit: \`${SHA}\``),
      FREEZE(`- Futures-read approval id: \`a\`\n- Futures-read approval id: \`a\`\n- Futures frozen commit: ${SHA}`),
      FREEZE('- Futures-read approval id: a\n- Futures frozen commit: ' + SHA),
      FREEZE('- Futures-read approval id: `a`'),
      FREEZE(`<!-- hi -->\n- Futures-read approval id: \`a\`\n- Futures frozen commit: ${SHA}`),
      FREEZE(`\`\`\`\n- Futures-read approval id: \`a\`\n- Futures frozen commit: ${SHA}`),
    ];
    for (const text of cases) {
      const { docPath } = setup(text);
      expect(code(() => guard.assertFuturesRead({ to: B + 1, approvalId: 'a' }, { docPath }))).toBe('FREEZE_UNREADY');
    }
  });

  test('prose saying "not yet filled" makes a block unfilled; a stray id label makes it invalid', () => {
    const ok = `- Futures-read approval id: \`a\`\n- Futures frozen commit: ${SHA}`;
    expect(guard.parseFuturesFreeze(FREEZE(`${ok}\nThis was NOT YET FILLED before.`)).status).toBe('unfilled');
    const stray = guard.parseFuturesFreeze(FREEZE(`${ok}\nThe Futures-read approval id is chosen later.`));
    expect(stray.status).toBe('invalid');
    expect(guard.parseFuturesFreeze(FREEZE(ok.replace(SHA, 'A'.repeat(40)))).status).toBe('invalid');
    expect(guard.parseFuturesFreeze(FREEZE(` ${ok}`)).status).toBe('invalid');
  });

  test('every refusal names the doc and the pre-registration file; the id cap matches the regex', () => {
    const { ID_MAX_LENGTH } = require('../src/backtest/holdout');
    expect(ID_MAX_LENGTH).toBe(64);
    const { docPath } = setup(GOOD);
    const message = (fn) => {
      try {
        fn();
      } catch (err) {
        return err.message;
      }
      return '';
    };
    const none = message(() => guard.assertFuturesRead({ to: B + 1 }, { docPath }));
    const wrong = message(() => guard.assertFuturesRead({ to: B + 1, approvalId: 'nope' }, { docPath }));
    const gone = { docPath: `${docPath}.gone` };
    const missing = message(() => guard.assertFuturesRead({ to: B + 1, approvalId: 'a' }, gone));
    for (const text of [none, wrong, missing]) {
      expect(text).toContain('docs/go-no-go/preregistration-futures.md');
      expect(text).toContain('docs/futures-read-guard.md');
    }
  });

  test('a CRLF document and two listed ids parse', () => {
    const id = (x) => `- Futures-read approval id: \`${x}\``;
    const body = `${id('a')}\n${id('b')}\n- Futures frozen commit: ${SHA}`;
    const text = FREEZE(body).replace(/\n/g, '\r\n');
    expect(guard.parseFuturesFreeze(text)).toEqual({ status: 'ok', ids: ['a', 'b'], message: null });
    expect(guard.parseFuturesFreeze(null).status).toBe('invalid');
  });

  test('a bad range is refused', () => {
    expect(code(() => guard.assertFuturesRead({ to: 'soon' }))).toBe('RANGE');
    expect(code(() => guard.assertFuturesRead({ from: 'x', to: 1 }))).toBe('RANGE');
    expect(code(() => guard.assertFuturesRead({ from: null, to: null }))).toBe('PAST_BOUNDARY');
    expect(code(() => guard.assertFuturesRead())).toBe('PAST_BOUNDARY');
  });

  test('the guard does not change the BTC holdout guard', () => {
    const holdout = require('../src/backtest/holdout');
    expect(typeof holdout.assertRangeAllowed).toBe('function');
    expect(Object.keys(holdout)).not.toContain('assertFuturesRead');
  });
});
