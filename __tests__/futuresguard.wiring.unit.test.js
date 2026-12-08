/*
 * Every bar loader refuses a CME futures manifest unless the futures read guard calls it (issue #442), and the BTC
 * paths (perpetual and dated Deribit) read as before. Synthetic fixtures only; no network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { loadBars, loadBarsBehindFuturesGuard } = require('../src/backtest/barstore');
const { loadFuturesBars } = require('../src/backtest/futuresguard');
const { loadDatedSeries, datedPlan, contractManifestPath } = require('../src/backtest/dateddata');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const { INSTRUMENT } = require('./fixtures/backtest-scenario');

const MIN = 60000;
const FROM = Date.UTC(2024, 2, 1);
const TO = Date.UTC(2024, 2, 2);
const HEADER = 'time_ms,open,high,low,close,volume';

/** Writes a one-file bars manifest in `dir`; `extra` is merged into the manifest (the futures marks). */
function writeStore(dir, extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const rows = [0, 1, 2].map((i) => `${FROM + i * MIN},1,2,0.5,1.5,4`);
  const csv = `${HEADER}\n${rows.join('\n')}\n`;
  fs.writeFileSync(path.join(dir, 'bars.csv'), csv);
  const sha256 = crypto.createHash('sha256').update(csv).digest('hex');
  const entry = { rows: 3, sha256, from_ms: FROM, to_ms: FROM + 2 * MIN };
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ resolution: '1', files: { 'bars.csv': entry }, ...extra }));
  return manifestPath;
}

const code = (fn) => {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return 'allowed';
};

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-wiring-test-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a futures manifest read outside the guard is refused', () => {
  const MARKS = {
    'the dataset field the converter writes': [{ dataset: 'cme-futures-1' }, 'x'],
    'the format field of the top-level manifest': [{ format: 'cme-futures-1' }, 'x'],
    'a root field': [{ root: 'NQ' }, 'x'],
    'a contract symbol': [{ symbol: 'GCZ5' }, 'x'],
    'a unique contract name (issue #475)': [{ symbol: 'ESZ2018' }, 'x'],
    'an ES folder in the path, with no field at all': [{}, 'ES'],
  };

  describe.each(Object.entries(MARKS))('marked by %s', (name, [extra, folder]) => {
    test('loadBars refuses it before opening a CSV', () => {
      const manifestPath = writeStore(path.join(tmp, folder, 'one'), extra);
      fs.rmSync(path.join(tmp, folder, 'one', 'bars.csv'));
      expect(code(() => loadBars({ manifestPath }))).toBe('FUTURES_GUARDED');
    });

    test('the historical connector refuses it through options.data', () => {
      const manifestPath = writeStore(path.join(tmp, folder, 'two'), extra);
      const data = { manifestPath, from: FROM, to: TO };
      const build = () =>
        new HistoricalDataConnector({ instrument: INSTRUMENT, timeframes: [60], replayFrom: FROM + MIN, data });
      expect(code(build)).toBe('FUTURES_GUARDED');
    });

    test('loadDatedSeries refuses it, for the default loader', () => {
      const root = path.join(tmp, folder, 'root');
      const plan = datedPlan(FROM, TO);
      writeStore(path.dirname(contractManifestPath(root, plan.initial)), extra);
      expect(code(() => loadDatedSeries({ root, from: FROM, to: TO }))).toBe('FUTURES_GUARDED');
    });

    test('loadFuturesBars reads it, inside the boundary', () => {
      const manifestPath = writeStore(path.join(tmp, folder, 'three'), extra);
      expect(loadFuturesBars({ manifestPath, from: FROM, to: TO }).length).toBe(3);
    });
  });

  test('the message names the guard and the doc', () => {
    const manifestPath = writeStore(path.join(tmp, 'a'), { dataset: 'cme-futures-1' });
    expect(() => loadBars({ manifestPath })).toThrow(/loadFuturesBars.*docs\/futures-read-guard\.md/);
  });

  test('the guard still refuses a futures read past the boundary (the wiring did not widen it)', () => {
    const manifestPath = writeStore(path.join(tmp, 'b'), { dataset: 'cme-futures-1' });
    const to = Date.UTC(2025, 11, 1) + MIN;
    expect(code(() => loadFuturesBars({ manifestPath, from: FROM, to }))).toBe('PAST_BOUNDARY');
  });
});

describe('marks that are not strings, and calls with no options', () => {
  test('a numeric dataset, format or symbol is no mark; a BTC manifest with them loads', () => {
    const manifestPath = writeStore(path.join(tmp, 'n'), { dataset: 7, format: 8, symbol: 9 });
    expect(loadBars({ manifestPath }).length).toBe(3);
  });

  test('both readers still demand a manifest path when called with no options', () => {
    expect(code(() => loadBars())).toBe('MANIFEST');
    expect(code(() => loadBarsBehindFuturesGuard())).toBe('MANIFEST');
  });
});

describe('the BTC paths read as before', () => {
  test('a perpetual manifest, with an instrument field, loads through loadBars', () => {
    const manifestPath = writeStore(path.join(tmp, 'data', 'deribit', 'BTC-PERPETUAL', '1'), {
      instrument: 'BTC-PERPETUAL',
      source: 'Deribit',
    });
    expect(loadBars({ manifestPath }).length).toBe(3);
  });

  test('a dated Deribit contract manifest loads through loadBars', () => {
    const manifestPath = writeStore(path.join(tmp, 'BTC-29MAR24', '1'), { instrument: 'BTC-29MAR24' });
    expect(loadBars({ manifestPath, from: FROM, to: TO }).length).toBe(3);
  });

  test('the historical connector loads a perpetual manifest through options.data', () => {
    const manifestPath = writeStore(path.join(tmp, 'perp'), { instrument: 'BTC-PERPETUAL' });
    const c = new HistoricalDataConnector({
      instrument: INSTRUMENT,
      timeframes: [60],
      replayFrom: FROM + MIN,
      data: { manifestPath, from: FROM, to: TO },
    });
    expect(c.store.length).toBe(3);
  });

  test('loadDatedSeries opens the dated manifests (a short series is its own error, not a refusal)', () => {
    const root = path.join(tmp, 'deribit');
    const plan = datedPlan(FROM, TO);
    for (const c of plan.contracts) {
      writeStore(path.dirname(contractManifestPath(root, c.name)), { instrument: c.name });
    }
    expect(code(() => loadDatedSeries({ root, from: FROM, to: TO }))).not.toBe('FUTURES_GUARDED');
  });
});

describe('no source file reads bars except through the loaders that are checked', () => {
  const repo = path.resolve(__dirname, '..');
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === 'charting_library' || e.name === 'datafeeds' ? [] : walk(full);
      return e.name.endsWith('.js') ? [full] : [];
    });
  const files = [...walk(path.join(repo, 'src')), ...walk(path.join(repo, 'scripts'))];
  const rel = (list) => list.map((f) => path.relative(repo, f).split(path.sep).join('/')).sort();
  const namers = (needle) => rel(files.filter((f) => fs.readFileSync(f, 'utf8').includes(needle)));

  test('only barstore.js and futuresguard.js name the unguarded reader', () => {
    expect(namers('loadBarsBehindFuturesGuard')).toEqual(['src/backtest/barstore.js', 'src/backtest/futuresguard.js']);
  });

  test('the files that import the bar store are the known, checked list', () => {
    // A new loader must be added here on purpose, with a refusal test above; the two scripts/forward files are
    // frozen and BTC-only (they read config.data.manifest, a Deribit file).
    const importers = rel(files.filter((f) => /require\('[^']*\/barstore'\)/.test(fs.readFileSync(f, 'utf8'))));
    expect(importers).toEqual([
      'scripts/forward/carry-evaluate.js',
      'scripts/forward/carry-reproduce.js',
      'src/backtest/dateddata.js',
      'src/backtest/futuresguard.js',
      'src/backtest/historicalconnector.js',
    ]);
  });
});
