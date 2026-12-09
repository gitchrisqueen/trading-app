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
    const evalDir = path.join(dir, 'logs');
    fs.mkdirSync(evalDir);
    const docPath = path.join(dir, 'prereg.md');
    if (docText !== null) fs.writeFileSync(docPath, docText);
    const rows = [B - 120000, B - 60000, B, B + 60000].map((t) => `${t},1,2,0.5,1.5,4`);
    const csv = `${BAR_HEADER}\n${rows.join('\n')}\n`;
    fs.writeFileSync(path.join(dir, 'bars.csv'), csv);
    const sha = crypto.createHash('sha256').update(csv).digest('hex');
    const entry = { rows: 4, sha256: sha, from_ms: B - 120000, to_ms: B + 60000 };
    const manifest = { resolution: '1', files: { 'bars.csv': entry } };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    return { docPath, evalDir, manifestPath: path.join(dir, 'manifest.json') };
  }
  const code = (fn) => {
    try {
      fn();
    } catch (err) {
      return err.code;
    }
    return 'allowed';
  };

  // The default document is the committed pre-registration. A test that reads it with no `docPath` must not depend
  // on whether that file holds a freeze block yet, so it gives the default path a document of its own.
  const NO_BLOCK = '# Futures\nNo freeze block in this document.\n';
  const DEFAULT_ID = 'synthetic-default-id';
  const WITH_BLOCK = FREEZE(`- Futures-read approval id: \`${DEFAULT_ID}\`\n- Futures frozen commit: \`${SHA}\``);
  const realRead = fs.readFileSync;
  let defaultDocSpy = null;
  function stubDefaultDoc(text) {
    if (defaultDocSpy) defaultDocSpy.mockRestore();
    const target = path.resolve(guard.DEFAULT_PREREG_DOC);
    defaultDocSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
      if (typeof file === 'string' && path.resolve(file) === target) return text;
      return realRead.call(fs, file, ...rest);
    });
  }
  afterEach(() => {
    if (defaultDocSpy) defaultDocSpy.mockRestore();
    defaultDocSpy = null;
  });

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
    const { manifestPath, docPath, evalDir } = setup(GOOD);
    const bars = guard.loadFuturesBars({ manifestPath, docPath, evalDir, approvalId: 'fut-go-1' });
    expect(bars.length).toBe(4);
    expect(bars.time[3]).toBe(B + 60000);
  });

  test('a missing document refuses every read past the boundary, even with an id', () => {
    const { manifestPath, docPath } = setup(null);
    expect(code(() => guard.loadFuturesBars({ manifestPath, docPath, approvalId: 'fut-go-1' }))).toBe('FREEZE_UNREADY');
  });

  test('a default document with no freeze block refuses the default read', () => {
    stubDefaultDoc(NO_BLOCK);
    expect(code(() => guard.assertFuturesRead({ to: B + 1, approvalId: 'fut-go-1' }))).toBe('FREEZE_UNREADY');
  });

  test('a default document with a freeze block decides by its id: none or another id is refused, a listed id passes',
    () => {
      stubDefaultDoc(WITH_BLOCK);
      const { evalDir } = setup(GOOD);
      expect(code(() => guard.assertFuturesRead({ to: B + 1 }))).toBe('PAST_BOUNDARY');
      expect(code(() => guard.assertFuturesRead({ to: B + 1, approvalId: 'fut-go-1' }))).toBe('BAD_APPROVAL');
      const request = { to: B + 1, approvalId: DEFAULT_ID };
      const opts = { evalDir, now: '2026-12-09T10:00:00.000Z', commitSha: 'd'.repeat(40) };
      expect(code(() => guard.assertFuturesRead(request, opts))).toBe('allowed');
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

  describe('access log (issue #443)', () => {
    const NOW = '2026-12-09T10:00:00.000Z';
    const COMMIT = 'b'.repeat(40);
    const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
    const logFile = (evalDir) => path.join(evalDir, guard.LOG_FILE);
    const lines = (evalDir) => fs.readFileSync(logFile(evalDir), 'utf8').trim().split('\n');

    test('an allowed read past the boundary appends one hash-chained line, before the read', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir, now: NOW, commitSha: COMMIT, approvalId: 'fut-go-1' };
      const first = guard.loadFuturesBars({ ...opts, from: B - 60000, to: B + 60000 });
      expect(first.length).toBe(2);
      guard.loadFuturesBars({ ...opts, from: B });
      const [one, two] = lines(evalDir);
      expect(JSON.parse(one)).toEqual({
        seq: 1,
        time: NOW,
        approvalId: 'fut-go-1',
        from: new Date(B - 60000).toISOString(),
        to: new Date(B + 60000).toISOString(),
        boundary: '2025-12-01T00:00:00.000Z',
        commit: COMMIT,
        prev: '0'.repeat(64),
      });
      const second = JSON.parse(two);
      expect(second.seq).toBe(2);
      expect(second.to).toBeNull();
      expect(second.prev).toBe(sha256(one));
      expect(guard.checkFuturesLog({ evalDir })).toMatchObject({ ok: true, count: 2, error: null });
      expect(fs.existsSync(`${logFile(evalDir)}${guard.LOCK_SUFFIX}`)).toBe(false);
    });

    test('the line is written even when the read itself then fails', () => {
      const { docPath, evalDir } = setup(GOOD);
      const manifestPath = path.join(evalDir, 'missing.json');
      const run = () => guard.loadFuturesBars({ manifestPath, docPath, evalDir, approvalId: 'fut-go-1', to: B + 1 });
      expect(code(run)).toBe('MANIFEST');
      expect(lines(evalDir)).toHaveLength(1);
    });

    test('reads that need no id, and refused reads, leave no log', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      guard.loadFuturesBars({ manifestPath, docPath, evalDir, to: B });
      expect(code(() => guard.loadFuturesBars({ manifestPath, docPath, evalDir, to: B + 1 }))).toBe('PAST_BOUNDARY');
      const wrong = { manifestPath, docPath, evalDir, approvalId: 'nope' };
      expect(code(() => guard.loadFuturesBars(wrong))).toBe('BAD_APPROVAL');
      expect(fs.readdirSync(evalDir)).toEqual([]);
    });

    test('a broken chain, a malformed line or a missing newline refuses the read and leaves the log alone', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir, now: NOW, commitSha: COMMIT, approvalId: 'fut-go-1' };
      guard.loadFuturesBars(opts);
      guard.loadFuturesBars(opts);
      const good = fs.readFileSync(logFile(evalDir), 'utf8');
      const [one, two] = good.trim().split('\n');
      const withSecond = (change) => `${one}\n${JSON.stringify({ ...JSON.parse(two), ...change })}\n`;
      const bad = [
        `${JSON.stringify({ ...JSON.parse(one), approvalId: 'other' })}\n${two}\n`,
        `${two}\n${one}\n`,
        `${one}\n`.replace('"seq":1', '"seq":9'),
        `${one}\nnot json\n`,
        good.slice(0, -1),
        withSecond({ commit: 'xyz' }),
        withSecond({ approvalId: 'x'.repeat(65) }),
        withSecond({ approvalId: '' }),
        withSecond({ from: 'not a date' }),
        withSecond({ to: 5 }),
        withSecond({ time: 7 }),
        `${one}\n${JSON.stringify(null)}\n`,
      ];
      for (const text of bad) {
        fs.writeFileSync(logFile(evalDir), text);
        expect(code(() => guard.loadFuturesBars(opts))).toBe('LOG_BROKEN');
        expect(fs.readFileSync(logFile(evalDir), 'utf8')).toBe(text);
        expect(guard.checkFuturesLog({ evalDir }).ok).toBe(false);
      }
    });

    test('a held lock refuses the read with LOG_LOCKED and is never removed', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const lock = `${logFile(evalDir)}${guard.LOCK_SUFFIX}`;
      fs.writeFileSync(lock, '');
      const opts = { manifestPath, docPath, evalDir, approvalId: 'fut-go-1' };
      expect(code(() => guard.loadFuturesBars(opts))).toBe('LOG_LOCKED');
      expect(fs.existsSync(lock)).toBe(true);
      expect(fs.existsSync(logFile(evalDir))).toBe(false);
    });

    test('a log folder that cannot be written refuses the read (fail closed)', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir: path.join(evalDir, 'gone'), approvalId: 'fut-go-1' };
      expect(code(() => guard.loadFuturesBars(opts))).toBe('LOG_IO');
    });

    test('without a commit option the line records the real git HEAD', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      guard.loadFuturesBars({ manifestPath, docPath, evalDir, approvalId: 'fut-go-1' });
      const entry = JSON.parse(lines(evalDir)[0]);
      expect(entry.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(Math.abs(Date.parse(entry.time) - Date.now())).toBeLessThan(60000);
    });

    test('no resolvable commit, an unreadable log or an inverted range refuses the read and logs nothing', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir, approvalId: 'fut-go-1' };
      const spy = jest.spyOn(require('child_process'), 'execFileSync').mockImplementation(() => 'not a sha');
      expect(code(() => guard.loadFuturesBars(opts))).toBe('NO_COMMIT');
      spy.mockImplementation(() => {
        throw new Error('no git');
      });
      expect(code(() => guard.loadFuturesBars(opts))).toBe('NO_COMMIT');
      spy.mockRestore();
      expect(fs.existsSync(logFile(evalDir))).toBe(false);
      fs.mkdirSync(logFile(evalDir));
      expect(code(() => guard.loadFuturesBars({ ...opts, commitSha: COMMIT }))).toBe('LOG_IO');
      fs.rmdirSync(logFile(evalDir));
      expect(code(() => guard.loadFuturesBars({ ...opts, from: B + 60000, to: B + 60000 }))).toBe('RANGE');
      expect(fs.existsSync(logFile(evalDir))).toBe(false);
    });

    test('a write error with no code is named in the LOG_IO message, and the lock is released', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir, commitSha: COMMIT, approvalId: 'fut-go-1' };
      const spy = jest.spyOn(fs, 'appendFileSync').mockImplementation(() => {
        throw new Error('disk on fire');
      });
      let message = '';
      try {
        guard.loadFuturesBars(opts);
      } catch (err) {
        message = err.message;
        expect(err.code).toBe('LOG_IO');
      }
      spy.mockRestore();
      expect(message).toContain('disk on fire');
      expect(message).not.toContain('undefined');
      expect(fs.existsSync(`${logFile(evalDir)}${guard.LOCK_SUFFIX}`)).toBe(false);
      expect(fs.existsSync(logFile(evalDir))).toBe(false);
    });

    test('checkFuturesLog with no options reads the committed eval folder, which has no futures log yet', () => {
      expect(guard.checkFuturesLog()).toMatchObject({ ok: true, count: 0 });
      expect(code(() => guard.loadFuturesBars())).toBe('PAST_BOUNDARY');
    });

    test('checkFuturesLog on a missing file is ok and empty', () => {
      const { evalDir } = setup(null);
      expect(guard.checkFuturesLog({ evalDir })).toMatchObject({ ok: true, count: 0, head: '0'.repeat(64) });
    });

    describe('expectedPrefix: the log must extend an earlier copy (issue #459)', () => {
      function twoLines() {
        const { manifestPath, docPath, evalDir } = setup(GOOD);
        const opts = { manifestPath, docPath, evalDir, now: NOW, commitSha: COMMIT, approvalId: 'fut-go-1' };
        guard.loadFuturesBars(opts);
        guard.loadFuturesBars(opts);
        const text = fs.readFileSync(logFile(evalDir), 'utf8');
        return { evalDir, text, one: `${text.split('\n')[0]}\n` };
      }

      test('a log equal to the copy, or longer than it, passes; an empty or null copy is no constraint', () => {
        const { evalDir, text, one } = twoLines();
        for (const expectedPrefix of [text, one, '', null, undefined]) {
          expect(guard.checkFuturesLog({ evalDir, expectedPrefix })).toMatchObject({ ok: true, count: 2 });
        }
        expect(guard.checkFuturesLogText(text, { expectedPrefix: text.slice(0, -1) }).ok).toBe(true);
      });

      test('lines cut off the end fail: fewer lines than the copy', () => {
        const { evalDir, text, one } = twoLines();
        fs.writeFileSync(logFile(evalDir), one);
        const check = guard.checkFuturesLog({ evalDir, expectedPrefix: text });
        expect(check).toMatchObject({ ok: false, count: 1, error: 'log has fewer lines than the reference copy' });
        expect(guard.checkFuturesLog({ evalDir }).ok).toBe(true);
      });

      test('a deleted log fails against a copy that has lines', () => {
        const { evalDir, text } = twoLines();
        fs.unlinkSync(logFile(evalDir));
        expect(guard.checkFuturesLog({ evalDir, expectedPrefix: text })).toMatchObject({ ok: false, count: 0,
          error: 'log has fewer lines than the reference copy' });
      });

      test('a log whose lines differ from the copy fails and names the first such line', () => {
        const { text } = twoLines();
        const [first, second] = text.trim().split('\n');
        const copy = `${first}\n${JSON.stringify({ ...JSON.parse(second), time: '2026-12-10T00:00:00.000Z' })}\n`;
        expect(guard.checkFuturesLogText(text, { expectedPrefix: copy })).toMatchObject({ ok: false, count: 2,
          error: 'line 2 differs from the reference copy' });
      });

      test('a broken chain is reported first, whatever the copy', () => {
        const { text } = twoLines();
        const [first, second] = text.trim().split('\n');
        const swapped = `${second}\n${first}\n`;
        expect(guard.checkFuturesLogText(swapped, { expectedPrefix: text }).error).toMatch(/line 1/);
        expect(guard.checkFuturesLogText(swapped, { expectedPrefix: text }).error).not.toMatch(/reference/);
      });
    });
  });

  describe('the holdout read: one logged call, then a grant (issue #441)', () => {
    const NOW = '2026-12-09T10:00:00.000Z';
    const COMMIT = 'c'.repeat(40);
    const logFile = (evalDir) => path.join(evalDir, guard.LOG_FILE);
    const lines = (evalDir) =>
      fs.existsSync(logFile(evalDir)) ? fs.readFileSync(logFile(evalDir), 'utf8').trim().split('\n') : [];
    const ID = 'fut-go-1';
    const range = { from: B - 120000, to: B + 120000, approvalId: ID };

    test('the one call logs once; inner reads with the id inside the range log nothing and read bars', async () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      const seen = await guard.withFuturesHoldoutRead(range, opts, async (record) => {
        expect(record).toMatchObject({ seq: 1, approvalId: ID });
        expect(guard.activeFuturesGrant()).toEqual({ approvalId: ID, fromMs: B - 120000, toMs: B + 120000 });
        const a = guard.loadFuturesBars({ manifestPath, from: B - 60000, to: B + 60000, approvalId: ID });
        expect(guard.assertFuturesRead({ from: B, to: B + 120000, approvalId: ID })).toEqual({ granted: true });
        return a.length;
      });
      expect(seen).toBe(2);
      expect(lines(evalDir)).toHaveLength(1);
      expect(guard.activeFuturesGrant()).toBeNull();
    });

    /** A dataset folder holding settlements.csv and a manifest that lists its sha256 (issue #555). */
    function settlementsDataset(dir, lines) {
      const text = `symbol,instrument_id,session_date,settlement_price,stat_flags\n${lines.join('\n')}\n`;
      fs.writeFileSync(path.join(dir, 'settlements.csv'), text);
      const sha = crypto.createHash('sha256').update(text).digest('hex');
      const manifest = { files: { 'settlements.csv': { sha256: sha } } };
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
      return dir;
    }

    test('settlements past the boundary are read like bars: only inside the grant, with no new log line', async () => {
      stubDefaultDoc(NO_BLOCK);
      const { docPath, evalDir } = setup(GOOD);
      const dataset = settlementsDataset(fs.mkdtempSync(path.join(os.tmpdir(), 'futures-guard-settle-')),
        ['ESZ2025,1,2025-11-28,100,7', 'ESH2026,2,2025-12-01,101,7', 'ESH2026,2,2025-12-02,102,7']);
      const grant = { from: B - 86400000, to: B + 86400000, approvalId: ID };
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      // outside any grant: no id refuses a range past the boundary; the id with a block-less default document too
      expect(code(() => guard.loadFuturesSettlements({ dataset, to: grant.to }))).toBe('PAST_BOUNDARY');
      expect(code(() => guard.loadFuturesSettlements({ dataset, ...grant }))).toBe('FREEZE_UNREADY');
      const inside = await guard.withFuturesHoldoutRead(grant, opts, async () =>
        guard.loadFuturesSettlements({ dataset, ...grant }));
      // the grant ends at 2025-12-02 00:00 UTC: rows dated before that day are kept, the 2nd's held back
      expect(inside.map((r) => r.sessionDate)).toEqual(['2025-11-28', '2025-12-01']);
      expect(inside.heldBack).toBe(1);
      expect(lines(evalDir)).toHaveLength(1);
      // a settlements read with the id for a range the grant does not cover is decided as before (and logged)
      await guard.withFuturesHoldoutRead(grant, opts, async () => {
        expect(code(() => guard.loadFuturesSettlements({ dataset, ...grant, to: grant.to + 1, docPath: undefined })))
          .toBe('FREEZE_UNREADY');
      });
      fs.rmSync(dataset, { recursive: true, force: true });
    });

    test('an open-ended settlements read with a listed id is logged like an open-ended bar read', () => {
      const { docPath, evalDir } = setup(GOOD);
      const dataset = settlementsDataset(fs.mkdtempSync(path.join(os.tmpdir(), 'futures-guard-settle-')),
        ['ESZ2025,1,2025-11-28,100,7', 'ESH2026,2,2026-03-02,101,7']);
      const rows = guard.loadFuturesSettlements({ dataset, docPath, evalDir, now: NOW, commitSha: COMMIT,
        approvalId: ID });
      expect(rows.map((r) => r.sessionDate)).toEqual(['2025-11-28', '2026-03-02']);
      expect(rows.heldBack).toBe(0);
      expect(lines(evalDir)).toHaveLength(1);
      expect(JSON.parse(lines(evalDir)[0])).toMatchObject({ seq: 1, approvalId: ID, from: null, to: null });
      fs.rmSync(dataset, { recursive: true, force: true });
    });

    test('inside the grant, a read outside the range, without the id or open-ended is decided as before', async () => {
      stubDefaultDoc(NO_BLOCK);
      const { docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      await guard.withFuturesHoldoutRead(range, opts, async () => {
        expect(code(() => guard.assertFuturesRead({ from: B, to: B + 120001 }))).toBe('PAST_BOUNDARY');
        // the inner call has no docPath of its own, so the default document decides: it has no freeze block
        const refused = [
          { from: B, to: B + 120001, approvalId: ID },
          { from: B, approvalId: ID },
          { from: B + 60000, to: B + 30000, approvalId: ID },
          { from: B, to: B + 1, approvalId: 'other' },
        ];
        for (const request of refused) expect(code(() => guard.assertFuturesRead(request))).toBe('FREEZE_UNREADY');
      });
      expect(lines(evalDir)).toHaveLength(1);
    });

    test('the freeze block is read on every granted call: an id removed meanwhile is refused', async () => {
      const { docPath, evalDir } = setup(GOOD);
      await guard.withFuturesHoldoutRead(range, { docPath, evalDir, now: NOW, commitSha: COMMIT }, async () => {
        fs.writeFileSync(docPath, GOOD.replace('fut-go-1', 'fut-go-2'));
        expect(code(() => guard.assertFuturesRead({ from: B, to: B + 1, approvalId: ID }))).toBe('BAD_APPROVAL');
        fs.writeFileSync(docPath, FREEZE('Not yet filled'));
        expect(code(() => guard.assertFuturesRead({ from: B, to: B + 1, approvalId: ID }))).toBe('FREEZE_UNREADY');
      });
    });

    test('one grant at a time; it ends when the work throws; a refused call opens none', async () => {
      const { docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      const failing = guard.withFuturesHoldoutRead(range, opts, async () => {
        await expect(guard.withFuturesHoldoutRead(range, opts, async () => 1)).rejects.toMatchObject({
          code: 'READ_OPEN',
        });
        throw new Error('work failed');
      });
      await expect(failing).rejects.toThrow('work failed');
      expect(guard.activeFuturesGrant()).toBeNull();
      let ran = false;
      const refused = guard.withFuturesHoldoutRead({ ...range, approvalId: 'nope' }, opts, async () => {
        ran = true;
      });
      await expect(refused).rejects.toMatchObject({ code: 'BAD_APPROVAL' });
      expect(ran).toBe(false);
      expect(guard.activeFuturesGrant()).toBeNull();
    });

    test('the one call names both ends, and its range reaches the boundary', async () => {
      stubDefaultDoc(NO_BLOCK);
      const { docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir };
      for (const bad of [{ to: B + 1 }, { from: B }, { from: B - 2, to: B }]) {
        const call = guard.withFuturesHoldoutRead({ ...bad, approvalId: ID }, opts, async () => 1);
        await expect(call).rejects.toMatchObject({ code: 'RANGE' });
      }
      await expect(guard.withFuturesHoldoutRead(undefined, opts, async () => 1)).rejects.toMatchObject({
        code: 'RANGE',
      });
      // no options: the default document decides, which has no freeze block
      await expect(guard.withFuturesHoldoutRead(range, undefined, async () => 1)).rejects.toMatchObject({
        code: 'FREEZE_UNREADY',
      });
      expect(lines(evalDir)).toEqual([]);
    });

    test('a continuous series may reach past the boundary only inside the grant, up to its end', async () => {
      const cont = require('../src/backtest/cmecontinuous');
      const schedule = { held: [{ tradeDate: '2025-12-01', contract: 'ESH6' }], rolls: [] };
      const bar = (time) => ({ time, open: 1, high: 1, low: 1, close: 1, volume: 1 });
      const minuteBars = { ESH6: [bar(B + 60000)] };
      expect(() => cont.continuousSeries({ minuteBars, schedule, toMs: B + 120000 })).toThrow(/futures holdout/);
      const { docPath, evalDir } = setup(GOOD);
      await guard.withFuturesHoldoutRead(range, { docPath, evalDir, now: NOW, commitSha: COMMIT }, async () => {
        expect(cont.continuousSeries({ minuteBars, schedule, fromMs: B, toMs: B + 120000 }).length).toBe(1);
        expect(() => cont.continuousSeries({ minuteBars, schedule, toMs: B + 120001 })).toThrow(/futures holdout/);
        const late = { ESH6: [bar(B + 120000)] };
        const call = () => cont.continuousSeries({ minuteBars: late, schedule, toMs: B + 120000 });
        expect(call).toThrow(/end of the open holdout read/);
      });
    });

    test('logRerunCause appends a cause line that the chain accepts; a bad one is refused', () => {
      stubDefaultDoc(NO_BLOCK);
      const { docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      guard.assertFuturesRead(range, opts);
      const request = { approvalId: ID, attempt: 'fsd-holdout-a2', cause: 'the host rebooted' };
      const line = guard.logRerunCause(request, opts);
      expect(line).toEqual({
        seq: 2,
        time: NOW,
        event: 'rerun-cause',
        attempt: 'fsd-holdout-a2',
        cause: 'the host rebooted',
        approvalId: ID,
        from: null,
        to: null,
        boundary: '2025-12-01T00:00:00.000Z',
        commit: COMMIT,
        prev: crypto.createHash('sha256').update(lines(evalDir)[0]).digest('hex'),
      });
      expect(guard.checkFuturesLog({ evalDir })).toMatchObject({ ok: true, count: 2 });
      const bad = [
        [{ approvalId: '', attempt: 'a2', cause: 'x' }, 'BAD_APPROVAL'],
        [{ approvalId: 'x'.repeat(65), attempt: 'a2', cause: 'x' }, 'BAD_APPROVAL'],
        [{ approvalId: ID, attempt: '-a2', cause: 'x' }, 'BAD_CAUSE'],
        [{ approvalId: ID, attempt: 7, cause: 'x' }, 'BAD_CAUSE'],
        [{ approvalId: ID, attempt: 'a2', cause: ' ' }, 'BAD_CAUSE'],
        [{ approvalId: ID, attempt: 'a2', cause: 'a\nb' }, 'BAD_CAUSE'],
        [{ approvalId: ID, attempt: 'a2', cause: 'x'.repeat(501) }, 'BAD_CAUSE'],
        [{ approvalId: 'other', attempt: 'a2', cause: 'x' }, 'BAD_APPROVAL'],
      ];
      for (const [req, expected] of bad) expect(code(() => guard.logRerunCause(req, opts))).toBe(expected);
      expect(code(() => guard.logRerunCause(undefined, opts))).toBe('BAD_APPROVAL');
      fs.writeFileSync(docPath, FREEZE('Not yet filled'));
      const unready = { approvalId: ID, attempt: 'a2', cause: 'x' };
      expect(code(() => guard.logRerunCause(unready, opts))).toBe('FREEZE_UNREADY');
      expect(code(() => guard.logRerunCause(unready))).toBe('FREEZE_UNREADY');
      expect(lines(evalDir)).toHaveLength(2);
    });

    test('a cause line may pin a record hash (issue #524); a malformed pin is refused and breaks the chain', () => {
      const { docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      const pin = 'ab'.repeat(32);
      const req = { approvalId: ID, attempt: 'fsd-holdout-a2', cause: 'x', recordSha256: pin };
      const line = guard.logRerunCause(req, opts);
      expect(line.record_sha256).toBe(pin);
      expect(guard.checkFuturesLog({ evalDir })).toMatchObject({ ok: true, count: 1 });
      for (const bad of ['ab', 'AB'.repeat(32), 7, null]) {
        const badReq = { ...req, recordSha256: bad };
        expect(code(() => guard.logRerunCause(badReq, opts))).toBe('BAD_CAUSE');
      }
      const good = JSON.parse(lines(evalDir)[0]);
      fs.writeFileSync(logFile(evalDir), `${JSON.stringify({ ...good, record_sha256: 'nope' })}\n`);
      expect(guard.checkFuturesLog({ evalDir }).ok).toBe(false);
    });

    test('logEmissionBegin appends an emission-begin line that the chain accepts; a bad request is refused', () => {
      const { docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      guard.assertFuturesRead(range, opts);
      const pin = 'cd'.repeat(32);
      const line = guard.logEmissionBegin({ approvalId: ID, attempt: 'fsd-holdout-a1', recordSha256: pin }, opts);
      expect(line).toEqual({
        seq: 2,
        time: NOW,
        event: 'emission-begin',
        attempt: 'fsd-holdout-a1',
        record_sha256: pin,
        approvalId: ID,
        from: null,
        to: null,
        boundary: '2025-12-01T00:00:00.000Z',
        commit: COMMIT,
        prev: crypto.createHash('sha256').update(lines(evalDir)[0]).digest('hex'),
      });
      expect(guard.checkFuturesLog({ evalDir })).toMatchObject({ ok: true, count: 2 });
      const good = { approvalId: ID, attempt: 'fsd-holdout-a1', recordSha256: pin };
      const bad = [
        [{ ...good, approvalId: '' }, 'BAD_APPROVAL'],
        [{ ...good, approvalId: 'other' }, 'BAD_APPROVAL'],
        [{ ...good, attempt: '-a1' }, 'BAD_ATTEMPT'],
        [{ ...good, attempt: 7 }, 'BAD_ATTEMPT'],
        [{ ...good, recordSha256: undefined }, 'BAD_RECORD_HASH'],
        [{ ...good, recordSha256: 'ab' }, 'BAD_RECORD_HASH'],
        [{ ...good, recordSha256: 'AB'.repeat(32) }, 'BAD_RECORD_HASH'],
      ];
      for (const [req, expected] of bad) expect(code(() => guard.logEmissionBegin(req, opts))).toBe(expected);
      expect(code(() => guard.logEmissionBegin(undefined, opts))).toBe('BAD_APPROVAL');
      fs.writeFileSync(docPath, FREEZE('Not yet filled'));
      expect(code(() => guard.logEmissionBegin(good, opts))).toBe('FREEZE_UNREADY');
      expect(lines(evalDir)).toHaveLength(2);
    });

    test('a malformed emission-begin line breaks the chain', () => {
      const { docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      const pin = 'cd'.repeat(32);
      guard.logEmissionBegin({ approvalId: ID, attempt: 'fsd-holdout-a1', recordSha256: pin }, opts);
      const good = JSON.parse(lines(evalDir)[0]);
      const changes = [
        { attempt: '' },
        { attempt: 5 },
        { record_sha256: undefined },
        { record_sha256: 'nope' },
        { cause: 'a cause' },
        { from: '2025-12-01T00:00:00.000Z' },
        { to: '2025-12-01T00:00:00.000Z' },
      ];
      for (const change of changes) {
        fs.writeFileSync(logFile(evalDir), `${JSON.stringify({ ...good, ...change })}\n`);
        const check = guard.checkFuturesLog({ evalDir });
        expect(check).toMatchObject({ ok: false, error: 'line 1 is malformed or out of sequence' });
      }
    });

    test('a malformed cause line breaks the chain', () => {
      const { docPath, evalDir } = setup(GOOD);
      const opts = { docPath, evalDir, now: NOW, commitSha: COMMIT };
      guard.logRerunCause({ approvalId: ID, attempt: 'fsd-holdout-a2', cause: 'reboot' }, opts);
      const good = JSON.parse(lines(evalDir)[0]);
      const changes = [
        { event: 'other' },
        { attempt: '' },
        { cause: '' },
        { cause: 5 },
        { from: '2025-12-01T00:00:00.000Z' },
        { to: '2025-12-01T00:00:00.000Z' },
      ];
      for (const change of changes) {
        fs.writeFileSync(logFile(evalDir), `${JSON.stringify({ ...good, ...change })}\n`);
        const check = guard.checkFuturesLog({ evalDir });
        expect(check).toMatchObject({ ok: false, error: 'line 1 is malformed or out of sequence' });
      }
    });
  });

  describe('docPath and other test options are ignored outside a test run (issue #443)', () => {
    const saved = { env: process.env.NODE_ENV, worker: process.env.JEST_WORKER_ID };
    afterEach(() => {
      process.env.NODE_ENV = saved.env;
      process.env.JEST_WORKER_ID = saved.worker;
    });

    test('with NODE_ENV not test, a caller docPath does not open the read', () => {
      stubDefaultDoc(NO_BLOCK);
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir, approvalId: 'fut-go-1' };
      expect(code(() => guard.loadFuturesBars(opts))).toBe('allowed');
      process.env.NODE_ENV = 'production';
      expect(code(() => guard.loadFuturesBars(opts))).toBe('FREEZE_UNREADY');
      const request = { to: B + 1, approvalId: 'fut-go-1' };
      expect(code(() => guard.assertFuturesRead(request, { docPath, evalDir }))).toBe('FREEZE_UNREADY');
    });

    test('with no Jest worker, a caller docPath does not open the read', () => {
      stubDefaultDoc(NO_BLOCK);
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      delete process.env.JEST_WORKER_ID;
      const opts = { manifestPath, docPath, evalDir, approvalId: 'fut-go-1' };
      expect(code(() => guard.loadFuturesBars(opts))).toBe('FREEZE_UNREADY');
    });

    test('with NODE_ENV not test and a default document with a block, a caller docPath decides nothing', () => {
      stubDefaultDoc(WITH_BLOCK);
      const { docPath, evalDir } = setup(GOOD);
      process.env.NODE_ENV = 'production';
      // the caller's document lists fut-go-1, the default one lists only DEFAULT_ID: the default one decides
      const request = { to: B + 1, approvalId: 'fut-go-1' };
      expect(code(() => guard.assertFuturesRead(request, { docPath, evalDir }))).toBe('BAD_APPROVAL');
      expect(code(() => guard.assertFuturesRead({ to: B + 1 }, { docPath, evalDir }))).toBe('PAST_BOUNDARY');
    });

    test('the seam passes the four test options in a test run and drops them otherwise', () => {
      expect(guard.DEFAULT_PREREG_DOC).toMatch(/docs[\\/]go-no-go[\\/]preregistration-futures\.md$/);
      const given = { docPath: 'x', evalDir: 'y', now: 1, commitSha: 'z', other: 3 };
      expect(guard.testOptions(given)).toEqual({ docPath: 'x', evalDir: 'y', now: 1, commitSha: 'z' });
      expect(guard.testOptions()).toEqual({});
      process.env.NODE_ENV = 'production';
      expect(guard.testOptions(given)).toEqual({});
    });
  });

  describe('time bounds are epoch ms or ISO 8601 with Z (issue #443)', () => {
    const refused = [
      '2025-11-30',
      '2025-11-30T00:00:00',
      '2025-11-30 00:00:00Z',
      '2025-11-30T00:00:00+00:00',
      '2025-11-30T00:00:00.000-05:00',
      '2025-11-30T00:00:00z',
      '2025-11-30T24:00:00Z',
      '2025-11-30T00:00:60Z',
      '2025-11-30T00:00:00.1234Z',
      '2025-02-30T00:00:00Z',
      'Nov 30 2025 00:00:00 GMT',
      '12/01/2025',
      '',
      'soon',
      new Date(B),
      NaN,
      Infinity,
      8.64e15 + 1,
      -8.64e15 - 1,
      1e20,
      true,
      {},
    ];
    test.each(refused.map((value) => [String(value), value]))('%s is refused for from and for to', (label, value) => {
      expect(code(() => guard.assertFuturesRead({ from: value }))).toBe('RANGE');
      expect(code(() => guard.assertFuturesRead({ to: value }))).toBe('RANGE');
      expect(code(() => guard.assertFuturesRead({ from: value, to: B + 1, approvalId: 'fut-go-1' }))).toBe('RANGE');
    });

    test.each(['2025-11-30T00:00:00Z', '2025-11-30T00:00Z', '2025-11-30T00:00:00.5Z', '2024-02-29T23:59:59.999Z'])(
      '%s is accepted',
      (value) => {
        expect(code(() => guard.assertFuturesRead({ from: value, to: value }))).toBe('allowed');
      }
    );

    test('the largest and smallest bounds a Date can hold are accepted; one more is a RANGE, not a LOG_IO', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir, commitSha: 'c'.repeat(40), approvalId: 'fut-go-1' };
      expect(code(() => guard.assertFuturesRead({ from: -8.64e15, to: 8.64e15 }, { docPath }))).toBe('PAST_BOUNDARY');
      expect(code(() => guard.loadFuturesBars({ ...opts, from: 1e20 }))).toBe('RANGE');
      expect(fs.readdirSync(evalDir)).toEqual([]);
    });

    test('a refused bound reads nothing and logs nothing, even with a listed id', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir, approvalId: 'fut-go-1' };
      expect(code(() => guard.loadFuturesBars({ ...opts, to: '2025-12-02T00:00:00' }))).toBe('RANGE');
      expect(code(() => guard.loadFuturesBars({ ...opts, from: '2025-11-30', to: B + 1 }))).toBe('RANGE');
      expect(fs.readdirSync(evalDir)).toEqual([]);
    });

    test('loadBars gets epoch ms, so the host time zone never matters', () => {
      const { manifestPath, docPath, evalDir } = setup(GOOD);
      const opts = { manifestPath, docPath, evalDir, approvalId: 'fut-go-1' };
      const fromIso = new Date(B - 60000).toISOString();
      const bars = guard.loadFuturesBars({ ...opts, from: fromIso, to: '2025-12-01T00:01:00Z' });
      expect(Array.from(bars.time)).toEqual([B - 60000, B]);
      const entry = JSON.parse(fs.readFileSync(path.join(evalDir, guard.LOG_FILE), 'utf8').trim());
      expect(entry.from).toBe(fromIso);
    });
  });

  test('the guard does not change the BTC holdout guard', () => {
    const holdout = require('../src/backtest/holdout');
    expect(typeof holdout.assertRangeAllowed).toBe('function');
    expect(Object.keys(holdout)).not.toContain('assertFuturesRead');
  });
});
