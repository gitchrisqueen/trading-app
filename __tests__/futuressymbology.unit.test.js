/*
 * Unit tests for src/backtest/futuressymbology.js and the symbology cross-check in addBars (issue #484).
 * Synthetic fixtures only; no network, no real ids.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const data = require('../src/backtest/futuresdata');
const { parseSymbology, outrightRootOf } = require('../src/backtest/futuressymbology');

const px = (x) => String(Math.round(x * 1e9));
const ns = (y, m, d, h = 0, mi = 0) => BigInt(Date.UTC(y, m, d, h, mi)) * 1000000n;
const DEF_HEADER =
  'ts_recv,raw_symbol,instrument_id,asset,instrument_class,expiration,min_price_increment,unit_of_measure_qty,' +
  'unit_of_measure,currency';
const BAR_HEADER = 'ts_event,rtype,instrument_id,open,high,low,close,volume';
const gc = (ts, raw, id, cls, expiration) =>
  `${ts},${raw},${id},GC,${cls},${expiration},${px(0.1)},${px(100)},OZT,USD`;
const at = (t, id) => `${t},33,${id},${px(1800)},${px(1801)},${px(1799)},${px(1800.5)},2`;

// 500: outright GCN1, then a spread. 800: outright GCQ1, then outright GCG7 (the id is reused).
const DEFS = [
  DEF_HEADER,
  gc(ns(2021, 5, 1), 'GCN1', 500, 'F', ns(2021, 6, 28, 17, 30)),
  gc(ns(2021, 8, 26), 'GCM2-GSPU114', 500, 'S', ns(2022, 5, 28, 17, 30)),
  gc(ns(2021, 5, 1), 'GCQ1', 800, 'F', ns(2021, 7, 27, 17, 30)),
  gc(ns(2021, 9, 20), 'GCG7', 800, 'F', ns(2027, 1, 24, 17, 30)),
];
const BARS = [
  BAR_HEADER,
  at(ns(2021, 5, 1, 14), 500), // GCN1
  at(ns(2021, 6, 2, 14), 800), // GCQ1
  at(ns(2021, 9, 21, 14), 800), // GCG7, the same id after reuse
];
const entry = (d0, d1, s) => ({ d0, d1, s });
const doc = (result, extra = {}) => JSON.stringify({
  symbols: ['GC.FUT'], stype_in: 'raw_symbol', stype_out: 'instrument_id', start_date: '2021-01-01',
  end_date: '2027-03-01', partial: [], not_found: [], message: 'OK', status: 0, result, ...extra,
});
const AGREE = {
  GCN1: [entry('2021-05-01', '2021-07-29', '500')],
  'GCM2-GSPU114': [entry('2021-08-26', '2022-06-01', '500')],
  GCQ1: [entry('2021-05-01', '2021-08-28', '800')],
  GCG7: [entry('2021-10-20', '2027-02-25', '800')],
};

function convert(symbologyResult, bars = BARS, extra = {}) {
  const defs = data.loadDefinitions(DEFS, ['GC']);
  const acc = new Map();
  const symbology = parseSymbology(doc(symbologyResult, extra));
  data.addBars(bars, defs, acc, symbology);
  return acc;
}

describe('the symbology agrees with the definitions', () => {
  test('every outright bar is checked, a reused id resolves through both sources', () => {
    const acc = convert(AGREE);
    expect([...acc.keys()].sort()).toEqual(['GCG2027', 'GCN2021', 'GCQ2021']);
    expect(acc.crossChecked).toBe(3);
  });

  test('a bar the definitions drop as not an outright is not counted as checked', () => {
    const acc = convert(AGREE, [...BARS, at(ns(2021, 9, 21, 15), 500)]);
    expect(acc.droppedBy.not_outright).toBe(1);
    expect(acc.crossChecked).toBe(3);
  });

  test('without a symbology the bars convert as before and nothing is counted', () => {
    const defs = data.loadDefinitions(DEFS, ['GC']);
    const acc = new Map();
    data.addBars(BARS, defs, acc);
    expect(acc.crossChecked).toBeUndefined();
  });
});

describe('any disagreement refuses the conversion', () => {
  test('a different raw symbol names the id, the day and both symbols', () => {
    const wrong = { ...AGREE, GCN1: [], GCZ1: [entry('2021-05-01', '2021-07-29', '500')] };
    delete wrong.GCN1;
    expect(() => convert(wrong)).toThrow(
      'ohlcv-1m: instrument id 500 on 2021-06-01: definitions say GCN1, symbology says GCZ1'
    );
  });

  test('the reused id is refused when only the later symbol is wrong', () => {
    const wrong = {
      ...AGREE, GCG7: [entry('2021-10-20', '2027-02-25', '801')], GCH7: [entry('2021-10-20', '2027-02-25', '800')],
    };
    expect(() => convert(wrong)).toThrow(/instrument id 800 on 2021-10-21: definitions say GCG7, symbology says GCH7/);
  });

  test('a day with no mapping is refused, not skipped', () => {
    const gap = { ...AGREE, GCQ1: [entry('2021-07-03', '2021-08-28', '800')] };
    expect(() => convert(gap)).toThrow(
      'instrument id 800 on 2021-07-02: definitions say GCQ1, the symbology has no mapping for that day'
    );
  });

  test('a bar dropped as outside the outright life is counted when the symbology calls its id an outright', () => {
    const late = at(ns(2021, 6, 29, 14), 500); // 2021-07-29: after GCN1 expired, before the spread version starts
    const acc = convert({ ...AGREE, GCN1: [entry('2021-05-01', '2021-08-01', '500')] }, [...BARS, late]);
    expect(acc.droppedBy.outside_life).toBe(1);
    expect(acc.outsideLifeInSymbology).toBe(1);
    expect(acc.crossChecked).toBe(3);
    const none = convert({ ...AGREE, GCN1: [entry('2021-05-01', '2021-07-29', '500')] }, [...BARS, late]);
    expect(none.outsideLifeInSymbology).toBeUndefined();
  });

  test('a bar the definitions drop, which the symbology calls an outright of a wanted root, is refused', () => {
    const lost = { ...AGREE, GCV1: [entry('2021-05-01', '2021-09-01', '999')] };
    expect(() => convert(lost, [...BARS, at(ns(2021, 5, 2, 14), 999)])).toThrow(
      /id 999 on 2021-06-02: symbology says GCV1, an outright, but the definitions drop the bar as unknown_instrument/
    );
    const spread = { ...AGREE, 'GCV1-GCZ1': [entry('2021-05-01', '2021-09-01', '999')] };
    const acc = convert(spread, [...BARS, at(ns(2021, 5, 2, 14), 999)]);
    expect(acc.droppedBy.unknown_instrument).toBe(1);
  });
});

describe('parseSymbology fails closed', () => {
  const good = { GCN1: [entry('2021-05-01', '2021-07-29', '500')] };
  const PARTIAL_OK = (extra) => ({ status: 1, message: 'Partially resolved', partial: ['GCN1'], ...extra });
  test.each([
    ['text that is not JSON', 'nope', /is not JSON/],
    ['a JSON array', '[]', /not a JSON object/],
    ['a status other than 0', doc(good, { status: 2 }), /status is 2/],
    ['a message other than OK', doc(good, { message: 'Not found' }), /message is "Not found"/],
    ['symbols that did not resolve', doc(good, { not_found: ['X'] }), /not_found is not an empty list/],
    ['partly resolved symbols on a status 0 file', doc(good, { partial: ['GCN1'] }), /partial is not an empty list/],
    ['status 1 with a partial symbol missing from result', doc(good, PARTIAL_OK({ partial: ['GCN1', 'GCZ9'] })),
      /partial symbol "GCZ9" has no entry in result/],
    ['status 1 with a non-empty not_found', doc(good, PARTIAL_OK({ not_found: ['GCZ9'] })),
      /not_found is not an empty list/],
    ['status 1 with the message OK', doc(good, PARTIAL_OK({ message: 'OK' })), /message is "OK"; status 1 needs/],
    ['status 1 with no partial list', doc(good, PARTIAL_OK({ partial: undefined })), /partial is not a list/],
    ['status 3', doc(good, { status: 3 }), /status is 3, not 0 \(OK\) or 1/],
    ['status 0 with the message Partially resolved', doc(good, { message: 'Partially resolved' }),
      /message is "Partially resolved"; status 0 needs OK/],
    ['an output type it does not know', doc(good, { stype_out: 'parent' }), /stype_out is "parent"/],
    ['no result', doc(good, { result: null }), /no result object/],
    ['a parent symbol as a key', doc({ 'GC.FUT': [entry('2021-05-01', '2021-07-29', '500')] }),
      /not a raw symbol.*ES\.FUT/],
    ['an empty entry list', doc({ GCN1: [] }), /non-empty list/],
    ['an entry with no output', doc({ GCN1: [{ d0: '2021-05-01', d1: '2021-07-29' }] }), /bad entry/],
    ['an output that is not an id', doc({ GCN1: [entry('2021-05-01', '2021-07-29', 'GCQ1')] }),
      /not an instrument id/],
    ['a bad date', doc({ GCN1: [entry('2021-02-30', '2021-07-29', '500')] }), /d0 "2021-02-30"/],
    ['an end that is not after the start', doc({ GCN1: [entry('2021-05-01', '2021-05-01', '500')] }), /not before d1/],
    ['two symbols for one id on one day', doc({
      GCN1: [entry('2021-05-01', '2021-07-29', '500')], GCQ1: [entry('2021-07-01', '2021-08-01', '500')],
    }), /instrument id 500 maps to GCN1 and GCQ1 on 2021-07-01/],
  ])('refuses %s', (name, text, pattern) => {
    expect(() => parseSymbology(text, 'f.symbology.json')).toThrow(pattern);
    expect(() => parseSymbology(text, 'f.symbology.json')).toThrow(/^f\.symbology\.json:/);
  });

  test('reads the id-keyed shape, a half-open end and a hash of the exact text', () => {
    const text = JSON.stringify({
      stype_out: 'raw_symbol',
      result: {
        500: [entry('2021-05-01', '2021-07-29', 'GCN1')], 600: [entry('2021-05-01', '2021-07-29', 'GCZ1-GCG2')],
      },
    });
    const parsed = parseSymbology(text);
    expect(parsed.lookup('500', Date.UTC(2021, 5, 1, 12))).toBe('GCN1');
    expect(parsed.lookup('500', Date.UTC(2021, 6, 28, 23, 59))).toBe('GCN1');
    expect(parsed.lookup('500', Date.UTC(2021, 6, 29))).toBeUndefined();
    expect(parsed.lookup('777', Date.UTC(2021, 5, 1))).toBeUndefined();
    expect(parsed).toMatchObject({ idCount: 2, entryCount: 2 });
    expect(parsed.sha256).toBe(require('crypto').createHash('sha256').update(text).digest('hex'));
  });

  test('a long entry still clashes with a later entry that is not its neighbour', () => {
    const text = doc({
      GCN1: [entry('2021-05-01', '2021-05-11', '500'), entry('2021-05-03', '2021-05-04', '500')],
      GCQ1: [entry('2021-05-06', '2021-05-07', '500')],
    });
    expect(() => parseSymbology(text)).toThrow(/instrument id 500 maps to GCN1 and GCQ1 on 2021-05-06/);
  });

  test('two entries that name the same symbol may overlap', () => {
    const parsed = parseSymbology(doc({
      GCN1: [entry('2021-05-01', '2021-07-01', '500'), entry('2021-06-01', '2021-07-29', '500')],
    }));
    expect(parsed.lookup('500', Date.UTC(2021, 5, 15))).toBe('GCN1');
  });

  test('outrightRootOf names the root of an outright and nothing else', () => {
    expect(outrightRootOf('ESZ5')).toBe('ES');
    expect(outrightRootOf('GCG27')).toBe('GC');
    expect(outrightRootOf('ESZ5-ESH6')).toBeNull();
    expect(outrightRootOf('ES.FUT')).toBeNull();
  });
});

describe('a parent job that is partially resolved (status 1, #498)', () => {
  const result = {
    GCN1: [entry('2021-05-01', '2021-07-29', '500')], 'GCN1-GCQ1': [entry('2021-05-01', '2021-06-01', '9')],
  };
  const partly = (extra = {}) => doc(result, {
    status: 1, message: 'Partially resolved', stype_in: 'parent', partial: ['GCN1', 'GCN1-GCQ1'], ...extra,
  });

  test('is accepted when not_found is empty and every partial symbol is in result', () => {
    const parsed = parseSymbology(partly());
    expect(parsed).toMatchObject({ status: 1, partialCount: 2, notFoundCount: 0 });
    expect(parsed.lookup('500', Date.UTC(2021, 5, 1))).toBe('GCN1');
  });

  test('an empty partial list is accepted too', () => {
    expect(parseSymbology(partly({ partial: [] }))).toMatchObject({ status: 1, partialCount: 0 });
  });

  test('a status 0 file reports status 0 and no partial or not_found symbols', () => {
    expect(parseSymbology(doc(AGREE))).toMatchObject({ status: 0, partialCount: 0, notFoundCount: 0 });
  });

  test('still refuses a parent-symbol key, a bad entry and an id clash', () => {
    const parentKey = partly({ result: { 'GC.FUT': result.GCN1 }, partial: [] });
    expect(() => parseSymbology(parentKey)).toThrow(/not a raw symbol/);
    expect(() => parseSymbology(partly({ result: { GCN1: [] }, partial: [] }))).toThrow(/non-empty list/);
  });
});

describe('the manifest records the cross-check', () => {
  const written = (acc) => {
    const outDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'symb-test-')), 'out');
    const defs = data.loadDefinitions(DEFS, ['GC']);
    return data.writeDataset({ outDir, defs, bars: acc, settlements: [], source: 'test' });
  };

  test('passed: file hashes and the number of outright bars checked', () => {
    const acc = convert(AGREE);
    acc.symbologyFiles = { 'GC/ohlcv-1m-2021.symbology.json': 'a'.repeat(64) };
    acc.symbologyStatuses = { 'GC/ohlcv-1m-2021.symbology.json': { status: 1, partial: 2, not_found: 0 } };
    expect(written(acc).symbology_cross_check).toMatchObject({
      status: 'passed', outright_bars_checked: 3, files: { 'GC/ohlcv-1m-2021.symbology.json': 'a'.repeat(64) },
      file_status: { 'GC/ohlcv-1m-2021.symbology.json': { status: 1, partial: 2, not_found: 0 } },
    });
  });

  test('not run: the manifest says so', () => {
    const defs = data.loadDefinitions(DEFS, ['GC']);
    const acc = new Map();
    data.addBars(BARS, defs, acc);
    expect(written(acc).symbology_cross_check).toEqual({ status: 'not-run' });
  });
});
