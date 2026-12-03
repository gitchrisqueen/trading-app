/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the local path finder (src/backtest/localpaths.js) that keeps the trial ledger free of the folder layout
 * of the machine that wrote it (issue #147, docs/eval-trials.md "Local paths").
 */

const {localPathKind, findLocalPaths, redactLocalPaths} = require('../src/backtest/localpaths');

describe('what counts as a local absolute path', () => {
    test.each([
        ['/home/someone/data/x.csv', 'home-directory'],
        ['/Users/someone/data/x.csv', 'home-directory'],
        ['/root/data/x.csv', 'home-directory'],
        ['/root', 'home-directory'],
        ['/home', 'home-directory'],
        ['~/data/x.csv', 'home-directory'],
        ['~someone/data/x.csv', 'home-directory'],
        ['/tmp/trials-1/manifest.json', 'absolute-path'],
        ['/tmp', 'absolute-path'],
        ['/var/folders/ab/cd/T/x', 'absolute-path'],
        ['/opt/data/x', 'absolute-path'],
        ['/srv/x/y', 'absolute-path'],
        ['C:\\Users\\someone\\data', 'windows-path'],
        ['c:/data/x.csv', 'windows-path'],
        ['\\\\server\\share\\x', 'windows-path'],
        ['file:///home/someone/x', 'file-url'],
        ['file://localhost/x', 'file-url'],
    ])('%s is a %s', (text, kind) => {
        expect(localPathKind(text)).toBe(kind);
    });

    test.each([
        'open "/home/someone/x.csv" failed',
        "ENOENT: no such file or directory, open '/opt/data/x.csv'",
        'path=/opt/data/x',
        'in (/var/lib/x)',
        'files: /tmp/a, /tmp/b',
        'at /tmp.',
        'data:/home/x/y',
        '[/srv/x/y]',
    ])('a path inside text is found: %s', (text) => {
        expect(localPathKind(text)).not.toBeNull();
    });

    test.each([
        'data/deribit/BTC-PERPETUAL/1/manifest.json',
        'data/deribit/BTC-PERPETUAL/funding.csv',
        '../data/x.csv',
        './data/x.csv',
        'manifest.json',
        'https://example.com/a/b/c',
        'http://localhost:8080/home/x',
        '2019/05/01',
        '12/34',
        'and/or',
        'Sharpe 0.9 / 1.2',
        'a / b',
        '/',
        '/ ',
        '/x',
        '1D',
        '2026-12-03T04:31:28.489Z',
        'tr_470803881dd1e3c9',
        'the home directory',
        'Users/someone/x',
        'a~/b',
        '',
    ])('%j is not a local path', (text) => {
        expect(localPathKind(text)).toBeNull();
    });

    test('values that are not text have no path', () => {
        expect([null, undefined, 5, true, {}].map(localPathKind)).toEqual([null, null, null, null, null]);
    });
});

describe('paths after a separator are found too (a list, a pipe, a close bracket)', () => {
    test.each([
        'x;/home/alice/repo/y',
        'a|/opt/data/x',
        '(c)/tmp/x/y',
        'C:\\a;D:\\b',
        'k=1&/home/a/b',
        '{a}/home/a/b',
        'x>/opt/data/x',
        '#/home/a/b',
    ])('%s', (text) => {
        expect(localPathKind(text)).not.toBeNull();
    });

    test('every path in a list is redacted, and URLs and dates are still left alone', () => {
        expect(redactLocalPaths('/home/a/x;/home/b/y', '/work/repo')).toBe('<local-path>;<local-path>');
        expect(redactLocalPaths('C:\\a;D:\\b')).toBe('<local-path>;<local-path>');
        expect(localPathKind('https://h/a/b')).toBeNull();
        expect(localPathKind('2019/05/01;2020/01/01')).toBeNull();
    });
});

describe('findLocalPaths', () => {
    test('names the field of each path, never the path', () => {
        const record = {
            config: {data: {manifest: '/home/someone/data/m.json'}, fundingHistory: 'data/f.csv'},
            git: {dirty_paths: ['src/a.js', '/Users/someone/b.js']},
            purpose: 'fine',
            error: {message: 'cannot open /tmp/x/y'},
        };
        const found = findLocalPaths(record);
        expect(found).toEqual([
            {field: 'config.data.manifest', kind: 'home-directory'},
            {field: 'git.dirty_paths[1]', kind: 'home-directory'},
            {field: 'error.message', kind: 'absolute-path'},
        ]);
        expect(JSON.stringify(found)).not.toContain('someone');
    });

    test('checks the keys of an object, and a bare string', () => {
        const found = findLocalPaths({files: {'/home/someone/x.csv': {inner: '/tmp/a/b'}}});
        expect(found).toEqual([{field: 'files.<key> (key)', kind: 'home-directory'},
            {field: 'files.<key>.inner', kind: 'absolute-path'}]);
        expect(JSON.stringify(found)).not.toContain('someone');
        expect(findLocalPaths('/home/a/b')).toEqual([{field: '(value)', kind: 'home-directory'}]);
    });

    test('a record with only relative paths, numbers and nulls has none', () => {
        expect(findLocalPaths({a: 1, b: null, c: ['data/x.csv', {d: 'manifest.json'}], e: true})).toEqual([]);
    });
});

describe('a folder name with a space, and a path glued to letters (#171)', () => {
    test('the whole path is redacted when a folder name holds a space', () => {
        expect(redactLocalPaths('cannot open /Users/Jane Doe/work/x.csv now', '/work/repo'))
            .toBe('cannot open <local-path> now');
        expect(redactLocalPaths('cannot open C:\\Users\\Jane Doe\\x.csv now', '/work/repo'))
            .toBe('cannot open <local-path> now');
        expect(localPathKind(redactLocalPaths('open /home/a b/c d/e.csv', '/work/repo'))).toBeNull();
    });

    test('two paths in a row stay two paths, and a plain word after a path is kept', () => {
        expect(redactLocalPaths('copy /tmp/a /tmp/b done', '/work/repo')).toBe('copy <local-path> <local-path> done');
        expect(redactLocalPaths('open /opt/data/x.csv missing', '/work/repo')).toBe('open <local-path> missing');
    });

    test.each([
        ['opened/home/someone/x.csv', 'home-directory'],
        ['failed/Users/someone/x', 'home-directory'],
        ['atfile/root/data', 'home-directory'],
    ])('%s is a local path glued to letters', (text, kind) => {
        expect(localPathKind(text)).toBe(kind);
        expect(findLocalPaths({error: text})).toEqual([{field: 'error', kind}]);
    });

    test('a glued path is redacted and the letters before it are kept', () => {
        expect(redactLocalPaths('opened/home/someone/x.csv failed', '/work/repo')).toBe('opened<local-path> failed');
    });

    test.each([
        'https://host/home/page',
        'http://localhost:8080/home/x',
        'docs/api/home/someone/x',
        'data/homes/x',
        'data/home',
    ])('%s is not a local path', (text) => {
        expect(localPathKind(text)).toBeNull();
    });
});

describe('redactLocalPaths', () => {
    const root = '/work/repo';

    test('a path under the repo becomes relative; any other path is replaced', () => {
        expect(redactLocalPaths(`cannot read ${root}/data/y.csv or /home/someone/x.csv or ~/z`, root))
            .toBe('cannot read data/y.csv or <local-path> or <local-path>');
    });

    test('keeps the text around a path, its quotes and its punctuation', () => {
        expect(redactLocalPaths("ENOENT: no such file or directory, open '/home/someone/x.csv'", root))
            .toBe("ENOENT: no such file or directory, open '<local-path>'");
        expect(redactLocalPaths('(see /opt/data/x), then C:\\data\\x.csv.', root))
            .toBe('(see <local-path>), then <local-path>');
    });

    test('a folder that only starts with the repo name is not the repo', () => {
        expect(redactLocalPaths(`${root}-other/x/y`, root)).toBe('<local-path>');
        expect(redactLocalPaths(`${root}/`, root)).toBe('');
        expect(redactLocalPaths(`at ${root}`, root)).toBe('at ');
    });

    test('a root given with a trailing slash works, text with no path is unchanged, a non-string is returned as is',
        () => {
            expect(redactLocalPaths('open /work/repo/a/b', '/work/repo/')).toBe('open a/b');
            expect(redactLocalPaths('nothing here', root)).toBe('nothing here');
            expect(redactLocalPaths('x /home/a/b')).toBe('x <local-path>');
            expect(redactLocalPaths(5, root)).toBe(5);
        });

    test('what is left holds no path', () => {
        const text = 'a /home/x/y b /tmp/q c C:\\z\\w d ~/m e file:///n/o';
        expect(localPathKind(redactLocalPaths(text, root))).toBeNull();
    });
});
