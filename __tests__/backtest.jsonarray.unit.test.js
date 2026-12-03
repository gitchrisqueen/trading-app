/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Chunked JSON arrays (src/backtest/jsonarray.js, issue #100): the bytes and the hash are exactly those of
 * JSON.stringify, and the reader gives back the same array, so long ledgers can be written and read without one
 * giant string.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {hashJsonArray, writeJsonArray, readJsonArray, jsonArrayElements, JsonArrayHasher} =
    require('../src/backtest/jsonarray');
const {hashJson} = require('../src/backtest/runner');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

let dir;
beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonarray-'));
});
afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

const SAMPLES = [
    [],
    [1],
    [{type: 'fill', label: 'S:1|E:2|T:3|entry', price: 101.5, amount: 10, time: null}],
    [{a: 'brace } and bracket ] and comma , and quote " and backslash \\'}, {b: [1, [2, {c: 'x'}]]}, 'é ✓', null],
    [undefined, () => 1, {u: undefined}, NaN, -0, 1e-21],
];

describe('the same bytes as JSON.stringify', () => {
    test.each(SAMPLES.map(s => [JSON.stringify(s).slice(0, 40), s]))('%s', (_, sample) => {
        const file = path.join(dir, 'a.json');
        writeJsonArray(file, sample);
        expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(sample) + '\n');
        expect(hashJsonArray(sample)).toBe(sha256(JSON.stringify(sample)));
        expect(hashJson(sample)).toBe(sha256(JSON.stringify(sample)));
        expect(readJsonArray(file)).toEqual(JSON.parse(JSON.stringify(sample)));
    });

    test('across batch boundaries', () => {
        const big = Array.from({length: 25003}, (_, i) => ({i: i, s: `r${i},}`}));
        const file = path.join(dir, 'big.json');
        writeJsonArray(file, big);
        expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(big) + '\n');
        expect(hashJsonArray(big)).toBe(sha256(JSON.stringify(big)));
        expect(readJsonArray(file)).toEqual(big);
        expect(hashJson({not: 'an array'})).toBe(sha256(JSON.stringify({not: 'an array'})));
    });
});

describe('the reader', () => {
    const write = (text) => {
        const file = path.join(dir, 'r.json');
        fs.writeFileSync(file, text);
        return file;
    };

    test('accepts white space around the array', () => {
        expect(readJsonArray(write(' \n[ 1 , {"a":[2]} ]\r\n\t'))).toEqual([1, {a: [2]}]);
        expect(readJsonArray(write('[ ]'))).toEqual([]);
    });

    test('refuses anything that is not one JSON array', () => {
        expect(() => readJsonArray(write('{"a":1}'))).toThrow(/expected a JSON array/);
        expect(() => readJsonArray(write('[1,2'))).toThrow(/unterminated/);
        expect(() => readJsonArray(write('[1] x'))).toThrow(/after the JSON array/);
        expect(() => readJsonArray(write('[1,]'))).toThrow(SyntaxError);
        expect(() => readJsonArray(write('[1,,2]'))).toThrow(SyntaxError);
    });
});

describe('the element-at-a-time reader (issue #146)', () => {
    const write = (text) => {
        const file = path.join(dir, 'e.json');
        fs.writeFileSync(file, text);
        return file;
    };
    const all = (file, size) => Array.from(jsonArrayElements(file, size));

    test.each(SAMPLES.map(s => [JSON.stringify(s).slice(0, 30), s]))('%s: any read size', (_, sample) => {
        const file = path.join(dir, 'c.json');
        writeJsonArray(file, sample);
        const expected = JSON.parse(JSON.stringify(sample));
        // One byte at a time puts every boundary inside every element, string, escape and multi-byte character
        for (const size of [1, 2, 3, 5, 8, 64, 1 << 20]) {
            expect(all(file, size)).toEqual(expected);
        }
    });

    test('white space and refusals are the same at every read size', () => {
        for (const size of [1, 4, 100]) {
            expect(all(write(' \n[ 1 , {"a":[2]} ]\r\n\t'), size)).toEqual([1, {a: [2]}]);
            expect(all(write('[ ]'), size)).toEqual([]);
            expect(() => all(write(''), size)).toThrow(/expected a JSON array/);
            expect(() => all(write('  '), size)).toThrow(/expected a JSON array/);
            expect(() => all(write('{"a":1}'), size)).toThrow(/expected a JSON array/);
            expect(() => all(write('[1,2'), size)).toThrow(/unterminated/);
            expect(() => all(write('[1] x'), size)).toThrow(/after the JSON array/);
            expect(() => all(write('[1,]'), size)).toThrow(SyntaxError);
        }
    });

    test('elements arrive as they are read, and a fault comes after the elements before it', () => {
        const seen = [];
        const run = () => {
            for (const e of jsonArrayElements(write('[1,2,3] junk'), 2)) seen.push(e);
        };
        expect(run).toThrow(/after the JSON array/);
        expect(seen).toEqual([1, 2, 3]);
    });

    test('never reads the file as one string or one buffer, and closes the file', () => {
        const big = Array.from({length: 3000}, (_, i) => ({i: i, s: `r${i},}"\\`}));
        const file = path.join(dir, 'p.json');
        writeJsonArray(file, big);
        const size = fs.statSync(file).size;
        const realRead = fs.readSync;
        const reads = [];
        const whole = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
            throw new Error('the whole file was read');
        });
        const read = jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
            const n = realRead(...args);
            reads.push(n);
            return n;
        });
        const close = jest.spyOn(fs, 'closeSync');
        try {
            expect(all(file, 4096)).toEqual(big);
            expect(Math.max(...reads)).toBeLessThanOrEqual(4096);
            expect(reads.length).toBeGreaterThan(size / 4096 - 1);
            expect(close).toHaveBeenCalledTimes(1);
        } finally {
            whole.mockRestore();
            read.mockRestore();
            close.mockRestore();
        }
    });

    test('the incremental hash is the hash of JSON.stringify of the array', () => {
        const long = Array.from({length: 2500}, (_, i) => ({i: i, s: `r${i},}`}));
        for (const sample of SAMPLES.concat([long])) {
            const parsed = JSON.parse(JSON.stringify(sample));
            const hasher = new JsonArrayHasher();
            parsed.forEach(element => hasher.add(element));
            expect(hasher.digest()).toBe(hashJsonArray(parsed));
        }
    });
});
