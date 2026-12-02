/*
 * Unit tests for src/backtest/barstore.js. Synthetic CSV files in a temp directory.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { loadBars, iterateBars, BarStoreError, CSV_HEADER } = require('../src/backtest/barstore');

const MIN = 60000;
const JAN = Date.UTC(2024, 0, 31, 23, 58);
const FEB = Date.UTC(2024, 1, 1, 0, 0);

let dir;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'barstore-'));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function csv(times) {
    const rows = times.map((t, i) => `${t},${100 + i},${102 + i},${99 + i},${101 + i},${5 + i}`);
    return [CSV_HEADER, ...rows].join('\n') + '\n';
}

function sha(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

/** Writes files {name: text} and a manifest; `patch` edits manifest entries by name. */
function setup(files, patch = {}, extra = {}) {
    const manifest = { version: 1, instrument: 'TEST', resolution: '1', files: {}, ...extra };
    for (const [name, text] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), text);
        const lines = text.split('\n').filter(Boolean).slice(1);
        const times = lines.map((l) => Number(l.split(',')[0]));
        manifest.files[name] = {
            rows: lines.length, expected: lines.length, gaps: 0, sha256: sha(text),
            from_ms: times[0], to_ms: times[times.length - 1], ...(patch[name] || {}),
        };
    }
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    return manifestPath;
}

function twoMonths() {
    return setup({
        '2024-01.csv': csv([JAN, JAN + MIN]),
        '2024-02.csv': csv([FEB, FEB + MIN, FEB + 2 * MIN]),
    });
}

describe('loadBars', () => {
    test('loads all files across a month boundary into typed arrays', () => {
        const store = loadBars({ manifestPath: twoMonths() });
        expect(store.length).toBe(5);
        expect(store.time).toBeInstanceOf(Float64Array);
        expect(Array.from(store.time)).toEqual([JAN, JAN + MIN, FEB, FEB + MIN, FEB + 2 * MIN]);
        expect(store.open[0]).toBe(100);
        expect(store.high[1]).toBe(103);
        expect(store.low[2]).toBe(99);
        expect(store.close[4]).toBe(103);
        expect(store.volume[3]).toBe(6);
        expect(store.meta.files).toEqual(['2024-01.csv', '2024-02.csv']);
    });

    test('filters to [from, to) and skips files outside the range', () => {
        const store = loadBars({ manifestPath: twoMonths(), from: FEB, to: FEB + 2 * MIN });
        expect(Array.from(store.time)).toEqual([FEB, FEB + MIN]);
        expect(store.meta.files).toEqual(['2024-02.csv']);
    });

    test('accepts date strings, and files outside the range are never read', () => {
        const manifestPath = twoMonths();
        fs.writeFileSync(path.join(dir, '2024-01.csv'), 'corrupted'); // would fail sha if opened
        const store = loadBars({ manifestPath, from: '2024-02-01T00:00:00Z', to: '2024-02-02T00:00:00Z' });
        expect(store.length).toBe(3);
    });

    test('a range with no bars gives an empty store', () => {
        const store = loadBars({ manifestPath: twoMonths(), from: FEB + 10 * MIN, to: FEB + 20 * MIN });
        expect(store.length).toBe(0);
        expect(store.time.length).toBe(0);
    });

    test('fails loudly on a sha256 mismatch', () => {
        const manifestPath = twoMonths();
        fs.appendFileSync(path.join(dir, '2024-02.csv'), `${FEB + 3 * MIN},1,1,1,1,1\n`);
        expect(() => loadBars({ manifestPath })).toThrow(BarStoreError);
        expect(() => loadBars({ manifestPath })).toThrow(/sha256 mismatch for 2024-02\.csv/);
        try {
            loadBars({ manifestPath });
        } catch (error) {
            expect(error.code).toBe('SHA_MISMATCH');
        }
    });

    test('fails when a listed file is missing', () => {
        const manifestPath = twoMonths();
        fs.rmSync(path.join(dir, '2024-01.csv'));
        expect(() => loadBars({ manifestPath })).toThrow(BarStoreError);
        try {
            loadBars({ manifestPath });
        } catch (error) {
            expect(error.name).toBe('BarStoreError');
            expect(error.code).toBe('IO');
            expect(error.message).toMatch(/Cannot read 2024-01\.csv/);
        }
    });

    test('fails with a BarStoreError when a listed name is a directory', () => {
        const manifestPath = twoMonths();
        fs.rmSync(path.join(dir, '2024-01.csv'));
        fs.mkdirSync(path.join(dir, '2024-01.csv'));
        expect(() => loadBars({ manifestPath })).toThrow(BarStoreError);
    });

    test('refuses an oversize file before reading it', () => {
        const manifestPath = twoMonths();
        fs.truncateSync(path.join(dir, '2024-02.csv'), 300 * 1024 * 1024); // sparse, costs no disk
        expect(() => loadBars({ manifestPath })).toThrow(/larger than/);
    });

    test('fails when the row count disagrees with the manifest', () => {
        const manifestPath = setup({ '2024-02.csv': csv([FEB, FEB + MIN]) }, { '2024-02.csv': { rows: 3 } });
        expect(() => loadBars({ manifestPath })).toThrow(/manifest says 3 rows, file has 2/);
    });

    test('rejects a wrong header, bad rows, off-minute and unsorted times', () => {
        const bad = {
            header: 'a,b,c\n',
            short: `${CSV_HEADER}\n${FEB},1,2\n`,
            nan: `${CSV_HEADER}\n${FEB},1,2,x,4,5\n`,
            empty: `${CSV_HEADER}\n${FEB},1,2,,4,5\n`,
            offgrid: `${CSV_HEADER}\n${FEB + 1},1,2,3,4,5\n`,
            unsorted: `${CSV_HEADER}\n${FEB + MIN},1,2,3,4,5\n${FEB},1,2,3,4,5\n`,
            duplicate: `${CSV_HEADER}\n${FEB},1,2,3,4,5\n${FEB},1,2,3,4,5\n`,
        };
        for (const [label, text] of Object.entries(bad)) {
            const patch = { '2024-02.csv': { from_ms: FEB, to_ms: FEB + MIN, rows: 2 } };
            const manifestPath = setup({ '2024-02.csv': text }, patch);
            expect([label, () => loadBars({ manifestPath })]).toEqual([label, expect.any(Function)]);
            expect(() => loadBars({ manifestPath })).toThrow(BarStoreError);
        }
    });

    test('rejects time that goes backwards across files', () => {
        const manifestPath = setup({
            '2024-01.csv': csv([FEB]),
            '2024-02.csv': csv([FEB]),
        }, { '2024-02.csv': { from_ms: FEB + MIN, to_ms: FEB + MIN } });
        expect(() => loadBars({ manifestPath })).toThrow(/strictly increasing/);
    });

    test('rejects a bad manifest', () => {
        expect(() => loadBars({})).toThrow(/manifestPath is required/);
        expect(() => loadBars({ manifestPath: path.join(dir, 'nope.json') })).toThrow(/Cannot read manifest/);

        const notJson = path.join(dir, 'bad.json');
        fs.writeFileSync(notJson, '{');
        expect(() => loadBars({ manifestPath: notJson })).toThrow(BarStoreError);

        const noFiles = path.join(dir, 'nofiles.json');
        fs.writeFileSync(noFiles, JSON.stringify({ resolution: '1' }));
        expect(() => loadBars({ manifestPath: noFiles })).toThrow(/no "files"/);

        const wrongRes = setup({ '2024-02.csv': csv([FEB]) }, {}, { resolution: '60' });
        expect(() => loadBars({ manifestPath: wrongRes })).toThrow(/1-minute data is required/);
    });

    test('rejects manifest entries that escape the directory or lack fields', () => {
        const escape = path.join(dir, 'escape.json');
        fs.writeFileSync(escape, JSON.stringify({
            resolution: '1', files: { '../x.csv': { rows: 1, sha256: 'a'.repeat(64), from_ms: 0, to_ms: 0 } },
        }));
        expect(() => loadBars({ manifestPath: escape })).toThrow(/plain \.csv name/);

        const missing = path.join(dir, 'missing.json');
        fs.writeFileSync(missing, JSON.stringify({ resolution: '1', files: { '2024-02.csv': { rows: 1 } } }));
        expect(() => loadBars({ manifestPath: missing })).toThrow(/missing "sha256"/);

        const nullEntry = path.join(dir, 'null.json');
        fs.writeFileSync(nullEntry, JSON.stringify({ resolution: '1', files: { '2024-02.csv': null } }));
        expect(() => loadBars({ manifestPath: nullEntry })).toThrow(/missing "rows"/);
    });

    test('rejects manifest entries with bad types or values before allocating or reading', () => {
        const good = { rows: 1, sha256: 'a'.repeat(64), from_ms: FEB, to_ms: FEB };
        const bad = {
            negativeRows: { ...good, rows: -1 },
            hugeRows: { ...good, rows: 1e12 },
            stringRows: { ...good, rows: '5' },
            fractionalRows: { ...good, rows: 1.5 },
            shortSha: { ...good, sha256: 'abc' },
            upperSha: { ...good, sha256: 'A'.repeat(64) },
            numericSha: { ...good, sha256: 5 },
            stringTime: { ...good, from_ms: '1' },
            reversedTime: { ...good, from_ms: FEB + MIN, to_ms: FEB },
        };
        for (const [label, entry] of Object.entries(bad)) {
            const manifestPath = path.join(dir, `${label}.json`);
            fs.writeFileSync(manifestPath, JSON.stringify({ resolution: '1', files: { '2024-02.csv': entry } }));
            expect([label, () => loadBars({ manifestPath })]).toEqual([label, expect.any(Function)]);
            expect(() => loadBars({ manifestPath })).toThrow(BarStoreError);
            try {
                loadBars({ manifestPath });
            } catch (error) {
                expect([label, error.code]).toEqual([label, 'MANIFEST']);
            }
        }
    });

    test('refuses a range that would hold too many rows', () => {
        const files = {};
        for (let m = 1; m <= 5; m++) {
            files[`2024-0${m}.csv`] = {
                rows: 5000000,
                sha256: 'b'.repeat(64),
                from_ms: Date.UTC(2024, m - 1, 1),
                to_ms: Date.UTC(2024, m - 1, 2),
            };
        }
        const manifestPath = path.join(dir, 'big.json');
        fs.writeFileSync(manifestPath, JSON.stringify({ resolution: '1', files }));
        expect(() => loadBars({ manifestPath })).toThrow(/narrower range/);
    });

    test('rejects an invalid range', () => {
        const manifestPath = twoMonths();
        expect(() => loadBars({ manifestPath, from: 'garbage' })).toThrow(/Invalid from/);
        expect(() => loadBars({ manifestPath, from: FEB, to: FEB })).toThrow(/"to" must be after "from"/);
    });

    test('reports manifest gap counts', () => {
        const manifestPath = setup({ '2024-02.csv': csv([FEB, FEB + 3 * MIN]) }, { '2024-02.csv': { gaps: 2 } });
        expect(loadBars({ manifestPath }).meta.manifestGaps).toBe(2);
    });
});

describe('iterateBars', () => {
    test('yields bars oldest first with named fields', () => {
        const bars = [...iterateBars(loadBars({ manifestPath: twoMonths() }))];
        expect(bars).toHaveLength(5);
        expect(bars[0]).toEqual({ time: JAN, open: 100, high: 102, low: 99, close: 101, volume: 5 });
        expect(bars.map((b) => b.time)).toEqual([JAN, JAN + MIN, FEB, FEB + MIN, FEB + 2 * MIN]);
    });
});
