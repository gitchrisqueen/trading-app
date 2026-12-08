/*
 * Unit tests for src/backtest/futuresdata.js. Synthetic fixtures only; no network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { loadFuturesBars } = require('../src/backtest/futuresguard');
const data = require('../src/backtest/futuresdata');
const { loadBars } = require('../src/backtest/barstore');

const MIN_NS = 60000000000n;
const T0 = BigInt(Date.UTC(2025, 10, 28, 14, 30)) * 1000000n; // 2025-11-28 14:30 UTC, in ns
const px = (x) => String(Math.round(x * 1e9));
const exp = (y, m, d) => String(Date.UTC(y, m, d, 14, 30) * 1000000);
const DEF_HEADER =
  'ts_recv,raw_symbol,instrument_id,asset,instrument_class,expiration,min_price_increment,unit_of_measure_qty,' +
  'unit_of_measure,currency';
const DEFS = [
  DEF_HEADER,
  `0,ESZ5,100,ES,F,${Date.UTC(2025, 11, 19, 14, 30) * 1000000},${px(0.25)},${px(50)},USD,USD`,
  `0,ESH6,101,ES,F,${Date.UTC(2026, 2, 20, 14, 30) * 1000000},${px(0.25)},${px(50)},USD,USD`,
  `0,ESZ5-ESH6,102,ES,S,${Date.UTC(2025, 11, 19, 14, 30) * 1000000},${px(0.01)},0,USD,USD`,
  `0,CLZ5,103,CL,F,${Date.UTC(2025, 10, 20, 14, 30) * 1000000},${px(0.01)},${px(1000)},USD,USD`,
];
const BAR_HEADER = 'ts_event,rtype,instrument_id,open,high,low,close,volume';
const bar = (i, id, o, h, l, c, v) => `${T0 + BigInt(i) * MIN_NS},33,${id},${px(o)},${px(h)},${px(l)},${px(c)},${v}`;

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'futures-test-'));
}

describe('formatFixed', () => {
  test('prints exact decimals', () => {
    expect(data.formatFixed(5000250000000n)).toBe('5000.25');
    expect(data.formatFixed(50000000000n)).toBe('50');
    expect(data.formatFixed(-250000000n)).toBe('-0.25');
    expect(data.formatFixed(1n)).toBe('0.000000001');
  });
});

describe('loadDefinitions', () => {
  test('keeps outright ES futures, drops spreads and other roots, scales tick and point value', () => {
    const defs = data.loadDefinitions(DEFS, ['ES']);
    expect([...defs.keys()]).toEqual(['100', '101']);
    expect(defs.get('100')).toMatchObject({
      symbol: 'ESZ2025', rawSymbol: 'ESZ5', root: 'ES', tickSize: '0.25', pointValue: '50', currency: 'USD',
      unitOfMeasure: 'USD',
      expirationMs: Date.UTC(2025, 11, 19, 14, 30),
    });
  });

  test.each([
    ['a missing column', [DEF_HEADER.replace('asset', 'x'), DEFS[1]]],
    ['a quoted header', ['"a",b']],
    ['a short row', [DEF_HEADER, 'a,b']],
    ['a quoted field', [DEF_HEADER, `${DEFS[1]},"x"`.replace(',"x"', '').replace('ESZ5', '"ESZ5"')]],
    ['a pretty-printed price', [DEF_HEADER, DEFS[1].replace(px(0.25), '0.25')]],
    ['an unsafe symbol', [DEF_HEADER, DEFS[1].replace('ESZ5', 'E/../')]],
    ['no expiration', [DEF_HEADER, DEFS[1].replace(exp(2025, 11, 19), '18446744073709551615')]],
  ])('refuses %s', (name, lines) => {
    expect(() => data.loadDefinitions(lines, ['ES'])).toThrow(data.FuturesDataError);
  });

  test('refuses an empty input and one contract name on two ids, naming both ids and expirations', () => {
    expect(() => data.loadDefinitions([], ['ES'])).toThrow(/header/);
    const dup = [DEF_HEADER, DEFS[1], DEFS[1].replace(',100,', ',900,')];
    const when = 'expires 2025-12-19T14:30:00.000Z';
    expect(() => data.loadDefinitions(dup, ['ES'])).toThrow(
      new RegExp(`contract ESZ2025 maps to two instrument ids: 100 \\(ESZ5, ${when}\\) and 900 \\(ESZ5, ${when}\\)`)
    );
  });

  test('one id with two expirations: the latest ts_recv wins, in any file order, and the change is listed', () => {
    const early = (r) => r.replace(/^0,/, '1000000000,');
    const moved = DEFS[1].replace(/^0,/, '2000000000,').replace(exp(2025, 11, 19), exp(2025, 11, 20));
    for (const order of [[early(DEFS[1]), moved], [moved, early(DEFS[1])]]) {
      const defs = data.loadDefinitions([DEF_HEADER, ...order], ['ES']);
      expect(defs.get('100')).toMatchObject({ symbol: 'ESZ2025', expirationMs: Date.UTC(2025, 11, 20, 14, 30) });
      expect(defs.expirationChanges).toEqual([{
        instrument_id: '100',
        contract: 'ESZ2025',
        old_expiration: '2025-12-19T14:30:00.000Z',
        new_expiration: '2025-12-20T14:30:00.000Z',
        changed_at: '1970-01-01T00:00:02.000Z',
      }]);
    }
    expect(data.loadDefinitions(DEFS, ['ES']).expirationChanges).toEqual([]);
  });

  test('refuses expirations it cannot order: no ts_recv column, a shared ts_recv, or a flip back', () => {
    const moved = DEFS[1].replace(exp(2025, 11, 19), exp(2025, 11, 20));
    const bare = (r) => r.replace(/^0,/, '');
    const noCol = [DEF_HEADER.replace('ts_recv,', ''), bare(DEFS[1]), bare(moved)];
    expect(() => data.loadDefinitions(noCol, ['ES'])).toThrow(/id 100 has two expirations and no ts_recv/);
    expect(() => data.loadDefinitions([DEF_HEADER, DEFS[1], moved], ['ES'])).toThrow(/overlapping ts_recv/);
    const at = (t, r) => r.replace(/^0,/, `${t},`);
    const flip = [DEF_HEADER, at(1, DEFS[1]), at(2, moved), at(3, DEFS[1])];
    expect(() => data.loadDefinitions(flip, ['ES'])).toThrow(/overlapping ts_recv/);
  });

  test('a move that makes the year digit disagree is still refused', () => {
    const moved = DEFS[1].replace(/^0,/, '5,').replace(exp(2025, 11, 19), exp(2026, 0, 2));
    expect(() => data.loadDefinitions([DEF_HEADER, DEFS[1], moved], ['ES'])).toThrow(/does not agree/);
  });

  test.each([
    ['a symbol of another root', DEFS[1].replace('ESZ5', 'NQZ5')],
    ['no month code', DEFS[1].replace('ESZ5', 'ESA5')],
    ['a year that disagrees with the expiration', DEFS[1].replace('ESZ5', 'ESZ6')],
  ])('refuses %s', (name, row) => {
    expect(() => data.loadDefinitions([DEF_HEADER, row], ['ES'])).toThrow(data.FuturesDataError);
  });

  test.each([
    ['tick size', DEFS[1].replace(px(0.25), px(0.5)), /id 100 changes tickSize, 0.25 and 0.5/],
    ['unit of measure quantity', DEFS[1].replace(px(50), px(5)), /changes pointValue/],
    ['unit', DEFS[1].replace(',USD,USD', ',OZT,USD'), /changes unitOfMeasure/],
    ['currency', DEFS[1].replace(/USD$/, 'EUR'), /changes currency/],
    ['raw symbol', DEFS[1].replace('ESZ5', 'ESZ25'), /changes rawSymbol/],
    ['class', DEFS[1].replace(',F,', ',S,'), /changes asset or class, ES\/F and ES\/S/],
    ['asset', DEFS[1].replace(',ES,F,', ',NQ,F,'), /changes asset or class/],
  ])('refuses a change of %s in one instrument id, even with a later ts_recv', (name, changed, message) => {
    const later = changed.replace(/^0,/, '9,');
    expect(() => data.loadDefinitions([DEF_HEADER, DEFS[1], later], ['ES'])).toThrow(message);
    expect(() => data.loadDefinitions([DEF_HEADER, later, DEFS[1]], ['ES'])).toThrow(data.FuturesDataError);
  });

  test('spreads and other roots are left out', () => {
    const defs = data.loadDefinitions(DEFS, ['ES']);
    expect([...defs.keys()]).toEqual(['100', '101']);
  });

  test('accepts CRLF lines and a definition file without unit_of_measure', () => {
    const header = DEF_HEADER.replace('unit_of_measure,', '');
    const row = DEFS[1].replace(',USD,USD', ',USD');
    const defs = data.loadDefinitions([`${header}\r`, `${row}\r`, ''], ['ES']);
    expect(defs.get('100').unitOfMeasure).toBe('');
  });
});

describe('addBars', () => {
  const defs = data.loadDefinitions(DEFS, ['ES']);

  test('writes outright bars, drops spreads, counts the drops', () => {
    const acc = new Map();
    data.addBars(
      [BAR_HEADER, bar(0, 100, 5000, 5001, 4999.5, 5000.25, 7), bar(1, 100, 5000.25, 5002, 5000, 5001, 3),
        bar(0, 102, 1, 1, 1, 1, 1), bar(0, 101, 5100, 5100, 5100, 5100, 2)],
      defs, acc
    );
    expect(acc.get('ESZ2025').rows).toEqual([
      `${Number(T0 / 1000000n)},5000,5001,4999.5,5000.25,7`,
      `${Number(T0 / 1000000n) + 60000},5000.25,5002,5000,5001,3`,
    ]);
    expect(acc.get('ESH2026').rows).toHaveLength(1);
    expect(acc.dropped).toBe(1);
  });

  test('refuses a bar off the minute, out of order, or with pretty values', () => {
    const off = `${T0 + 5n},33,100,${px(1)},${px(1)},${px(1)},${px(1)},1`;
    expect(() => data.addBars([BAR_HEADER, off], defs, new Map())).toThrow(/not on a minute/);
    expect(() => data.addBars([BAR_HEADER, bar(1, 100, 1, 1, 1, 1, 1), bar(0, 100, 1, 1, 1, 1, 1)], defs, new Map()))
      .toThrow(/strictly increasing/);
    expect(() => data.addBars([BAR_HEADER, bar(0, 100, 1, 1, 1, 1, 1).replace(String(T0), '2025-11-28T14:30:00Z')],
      defs, new Map())).toThrow(/integer/);
  });
});

describe('loadSettlements', () => {
  const defs = data.loadDefinitions(DEFS, ['ES']);
  const header = 'ts_ref,instrument_id,stat_type,price,quantity,stat_flags,update_action';
  const day = (d) => BigInt(Date.UTC(2025, 10, d)) * 1000000n;

  test('keeps the last record per session day, only when final', () => {
    const rows = [
      header,
      `${day(26)},100,3,${px(5000)},0,2,1`, // preliminary
      `${day(26)},100,3,${px(5001)},0,3,1`, // final, last
      `${day(27)},100,3,${px(5010)},0,2,1`, // only preliminary: dropped
      `${day(26)},100,9,${px(1)},0,3,1`, // another stat type
      `${day(26)},999,3,${px(1)},0,3,1`, // unknown instrument
      `${day(28)},100,3,${px(5020)},0,3,2`, // deleted
    ];
    const out = data.loadSettlements(rows, defs);
    expect([...out]).toEqual([
      { symbol: 'ESZ2025', instrumentId: '100', sessionDate: '2025-11-26', price: '5001', flags: 3 },
    ]);
    expect(out.notFinal).toBe(1);
  });

  test('works without update_action and sorts by symbol then date', () => {
    const h = 'ts_ref,instrument_id,stat_type,price,stat_flags';
    const out = data.loadSettlements(
      [h, `${day(27)},101,3,${px(2)},1`, `${day(27)},100,3,${px(3)},1`, `${day(26)},100,3,${px(4)},1`], defs
    );
    expect(out.map((r) => `${r.symbol} ${r.sessionDate}`)).toEqual([
      'ESH2026 2025-11-27', 'ESZ2025 2025-11-26', 'ESZ2025 2025-11-27',
    ]);
  });
});

describe('verifyBarStart', () => {
  const t = Date.UTC(2025, 10, 28, 14, 30);
  const trades = [
    { timeMs: t + 1000, price: 10 }, { timeMs: t + 20000, price: 12 }, { timeMs: t + 59000, price: 11 },
    { timeMs: t + 61000, price: 9 }, { timeMs: t + 100000, price: 8 },
  ];
  const first = { time_ms: t, open: 10, high: 12, low: 10, close: 11 };
  const second = { time_ms: t + 60000, open: 9, high: 9, low: 8, close: 8 };

  test('passes when the bar covers the minute that starts at time_ms', () => {
    expect(data.verifyBarStart([first, second], trades)).toEqual({ ok: true, checked: 2, mismatches: [] });
  });

  test('fails when bars are stamped at their end', () => {
    const shifted = [{ ...first, time_ms: t + 60000 }, { ...second, time_ms: t + 120000 }];
    const result = data.verifyBarStart(shifted, trades);
    expect(result.ok).toBe(false);
    expect(result.mismatches).toContain(t + 60000);
  });

  test('is not ok when nothing could be checked', () => {
    expect(data.verifyBarStart([{ ...first, time_ms: 0 }], trades).ok).toBe(false);
  });
});

describe('a raw symbol reused a decade apart (issue #475)', () => {
  const REUSED = [
    DEF_HEADER,
    `0,ESZ8,200,ES,F,${Date.UTC(2018, 11, 21, 14, 30) * 1000000},${px(0.25)},${px(50)},USD,USD`,
    `0,ESZ8,300,ES,F,${Date.UTC(2028, 11, 15, 14, 30) * 1000000},${px(0.25)},${px(50)},USD,USD`,
  ];

  test('both contracts load under unique names and keep the raw symbol', () => {
    const defs = data.loadDefinitions(REUSED, ['ES']);
    expect(defs.get('200')).toMatchObject({ symbol: 'ESZ2018', rawSymbol: 'ESZ8' });
    expect(defs.get('300')).toMatchObject({ symbol: 'ESZ2028', rawSymbol: 'ESZ8' });
  });

  test('bars, settlements and the written dataset follow the instrument id', () => {
    const dir = tmp();
    const defs = data.loadDefinitions(REUSED, ['ES']);
    const bars = new Map();
    data.addBars([BAR_HEADER, bar(0, 200, 2700, 2701, 2699, 2700.5, 4), bar(0, 300, 5000, 5001, 4999, 5000.5, 9)],
      defs, bars);
    expect(bars.get('ESZ2018').rows[0]).toMatch(/,2700,2701,2699,2700.5,4$/);
    expect(bars.get('ESZ2028').rows[0]).toMatch(/,5000,5001,4999,5000.5,9$/);
    const day = BigInt(Date.UTC(2018, 10, 26)) * 1000000n;
    const stats = ['ts_ref,instrument_id,stat_type,price,quantity,stat_flags,update_action',
      `${day},200,3,${px(2700)},0,3,1`, `${day},300,3,${px(5000)},0,3,1`];
    const settlements = data.loadSettlements(stats, defs);
    expect(settlements.map((r) => `${r.symbol} ${r.instrumentId}`)).toEqual(['ESZ2018 200', 'ESZ2028 300']);
    const top = data.writeDataset({ outDir: dir, defs, bars, settlements, source: 'fixture' });
    expect(Object.keys(top.files).filter((k) => k.endsWith('bars.csv'))).toEqual([
      'ES/ESZ2018/bars.csv', 'ES/ESZ2028/bars.csv']);
    const manifestPath = path.join(dir, 'ES', 'ESZ2028', 'manifest.json');
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
      .toMatchObject({ raw_symbol: 'ESZ8', instrument_id: '300' });
    expect(fs.readFileSync(path.join(dir, 'definitions.csv'), 'utf8').split('\n').slice(1, 3)).toEqual([
      `ESZ2018,200,ES,${Date.UTC(2018, 11, 21, 14, 30)},0.25,50,USD,USD,ESZ8`,
      `ESZ2028,300,ES,${Date.UTC(2028, 11, 15, 14, 30)},0.25,50,USD,USD,ESZ8`]);
    // the guard marks still hold: the generic loader refuses, the futures guard reads
    expect(() => loadBars({ manifestPath })).toThrow(expect.objectContaining({ code: 'FUTURES_GUARDED' }));
    const first = path.join(dir, 'ES', 'ESZ2018', 'manifest.json');
    expect(loadFuturesBars({ manifestPath: first, to: Date.UTC(2025, 11, 1) }).length).toBe(1);
  });

  test('the folder-name mark still holds without the dataset fields', () => {
    const dir = tmp();
    const defs = data.loadDefinitions(REUSED, ['ES']);
    const bars = new Map();
    data.addBars([BAR_HEADER, bar(0, 200, 1, 1, 1, 1, 1)], defs, bars);
    data.writeDataset({ outDir: dir, defs, bars, settlements: [], source: 'fixture' });
    const manifestPath = path.join(dir, 'ES', 'ESZ2018', 'manifest.json');
    const bare = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const k of ['dataset', 'root', 'symbol']) delete bare[k];
    fs.writeFileSync(manifestPath, JSON.stringify(bare));
    expect(() => loadBars({ manifestPath })).toThrow(expect.objectContaining({ code: 'FUTURES_GUARDED' }));
  });
});

describe('expiration changes in the written dataset (issue #478)', () => {
  const at = (t, r) => r.replace(/^0,/, `${t},`);
  const moved = (r) => r.replace(exp(2025, 11, 19), exp(2025, 11, 20)).replace(exp(2026, 2, 20), exp(2026, 2, 21));

  test('repeated records of one expiration, in any ts_recv order, do not count as a change', () => {
    const lines = [DEF_HEADER, at(5, DEFS[1]), at(3, DEFS[1]), at(7, DEFS[1]), at(9, DEFS[1])];
    expect(data.loadDefinitions(lines, ['ES']).expirationChanges).toEqual([]);
  });

  test('every change reaches the top-level manifest, ordered by time then id; a plain map lists none', () => {
    const lines = [DEF_HEADER, at(1, DEFS[1]), at(1, DEFS[2]), at(4, moved(DEFS[2])), at(4, moved(DEFS[1]))];
    const defs = data.loadDefinitions(lines, ['ES']);
    expect(defs.expirationChanges).toHaveLength(2);
    const dir = tmp();
    const top = data.writeDataset({ outDir: dir, defs, bars: new Map(), settlements: [], source: 'fixture' });
    expect(top.expiration_changes.map((c) => c.instrument_id)).toEqual(['100', '101']);
    const plain = tmp();
    const none = data.writeDataset({
      outDir: plain, defs: new Map(defs), bars: new Map(), settlements: [], source: 'fixture',
    });
    expect(none.expiration_changes).toEqual([]);
  });
});

describe('writeDataset and the loader', () => {
  test('writes per-contract CSVs the bar store reads, with sha256 in every manifest', () => {
    const dir = tmp();
    const defs = data.loadDefinitions(DEFS, ['ES']);
    const bars = new Map();
    const lines = [BAR_HEADER, bar(0, 100, 5000, 5001, 4999, 5000.5, 7), bar(1, 100, 5000.5, 5002, 5000, 5001, 3)];
    data.addBars(lines, defs, bars);
    const settlements = [
      { symbol: 'ESZ2025', instrumentId: '100', sessionDate: '2025-11-28', price: '5001', flags: 3 },
    ];
    settlements.notFinal = 0;
    const top = data.writeDataset({ outDir: dir, defs, bars, settlements, source: 'fixture' });
    const barsFile = path.join(dir, 'ES', 'ESZ2025', 'bars.csv');
    const text = fs.readFileSync(barsFile, 'utf8');
    expect(text.split('\n')[0]).toBe(data.BAR_HEADER);
    expect(top.files['ES/ESZ2025/bars.csv'].sha256).toBe(crypto.createHash('sha256').update(text).digest('hex'));
    expect(top.files['definitions.csv'].rows).toBe(2);
    expect(top.summary).toMatchObject({ contracts: 1, bar_rows: 2, settlements: 1, dropped_bar_rows: 0 });
    expect(fs.readFileSync(path.join(dir, 'definitions.csv'), 'utf8')).toContain('ESZ2025,100,ES,');
    expect(fs.readFileSync(path.join(dir, 'settlements.csv'), 'utf8')).toContain('ESZ2025,100,2025-11-28,5001,3');
    const manifestPath = path.join(dir, 'ES', 'ESZ2025', 'manifest.json');
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8'))).toMatchObject({
      dataset: 'cme-futures-1', root: 'ES', symbol: 'ESZ2025', raw_symbol: 'ESZ5', instrument_id: '100',
    });
    // the generic loader refuses the converter's own output (issue #442); the futures guard reads it
    expect(() => loadBars({ manifestPath })).toThrow(expect.objectContaining({ code: 'FUTURES_GUARDED' }));
    const loaded = loadFuturesBars({ manifestPath, to: Date.UTC(2025, 11, 1) });
    expect(loaded.length).toBe(2);
    expect(loaded.close[1]).toBe(5001);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).format).toBe('cme-futures-1');
  });

  test('a non-empty outDir is refused and an empty one is replaced', () => {
    const dir = tmp();
    const defs = data.loadDefinitions(DEFS, ['ES']);
    const out = path.join(dir, 'ds');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'old.txt'), 'x');
    const args = { outDir: out, defs, bars: new Map(), settlements: [], source: 's' };
    expect(() => data.writeDataset(args)).toThrow(/not empty/);
    fs.rmSync(path.join(out, 'old.txt'));
    const top = data.writeDataset({ ...args, fetch: { fetched_at: 'x' } });
    expect(top.fetch).toEqual({ fetched_at: 'x' });
    expect(fs.existsSync(path.join(out, 'manifest.json'))).toBe(true);
  });

  test('a failure while writing leaves no outDir and no staging folder', () => {
    const dir = tmp();
    const defs = data.loadDefinitions(DEFS, ['ES']);
    const bars = new Map([['NOPE', { rows: ['1,1,1,1,1,1'], fromMs: 1, toMs: 1 }]]);
    const out = path.join(dir, 'ds');
    expect(() => data.writeDataset({ outDir: out, defs, bars, settlements: [], source: 's' })).toThrow();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('readLines streams a file by lines across chunk edges', () => {
    const dir = tmp();
    const file = path.join(dir, 'x.csv');
    fs.writeFileSync(file, 'aaa\nbbb\nccc');
    expect([...data.readLines(file, 5)]).toEqual(['aaa', 'bbb', 'ccc']);
    fs.writeFileSync(file, 'aaa\n');
    expect([...data.readLines(file, 3)]).toEqual(['aaa']);
  });
});
