/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {findLeaks, assertPublicSafe, parseDenylist, candidates, sha256} = require('../src/dashboard/leak');

const kinds = (value, options) => findLeaks(value, options).map((h) => h.kind);
// Made-up stand-ins for an exchange account user name and an internal system name: the real terms are only hashed.
const DENIED = ['acct-holder7', 'opsbrain'].map(sha256);

describe('the leak rule of the public dashboard (#531)', () => {
    test.each([
        ['host', 'served from box.example.lan today'],
        ['host', 'see https://intranet.corp:8443/page'],
        ['host', 'http://10.0.0.7/status'],
        ['host', 'peer 100.64.1.2 answered'],
        ['host', 'on localhost:3000'],
        ['host', 'node.tail1234.ts.net'],
        ['email', 'mail ops@example.com'],
        ['path', 'file at /home/someone/x'],
        ['path', '/Users/someone/state'],
        ['path', '/opt/app/state'],
        ['path', 'written to /tmp/out'],
        ['path', '/var/lib/trading-app'],
        ['path', 'see ~/notes'],
        ['path', 'C:\\Users\\x'],
        ['path', 'file:state.json'],
        ['key', 'CLIENT_ID=abc'],
        ['key', 'CLIENT_SECRET'],
        ['key', 'the secret is out'],
        ['key', 'a token'],
        ['key', 'api_key'],
        ['key', '-----BEGIN PRIVATE KEY-----'],
        ['hex', 'a'.repeat(32)],
        ['hex', 'commit 5c562047afa511055371c97f47c8a1905d10e4f8'],
        ['base64', 'QWxhZGRpbjpvcGVuIHNlc2FtZQ9xZXJ0eTEyMzQ1Njc4OTA'],
        ['base64', 'Zz9' + 'x'.repeat(30)],
        ['denied', 'account acct-holder7 filled'],
        ['denied', 'xxACCT_HOLDER7yy'.replace('_', '-')],
        ['denied', 'OPSBRAIN said'],
        ['denied', 'the opsbrainbot'],
        ['denied', 'ｏｐｓｂｒａｉｎ'],
        ['denied', 'ops\u200bbrain'],
    ])('a %s value is found: %j', (kind, text) => {
        expect(kinds({a: [{b: text}]}, {denyHashes: DENIED})).toContain(kind);
        expect(() => assertPublicSafe({a: text}, {denyHashes: DENIED})).toThrow(kind);
    });

    test('a forbidden key is found as well as a forbidden value, by its path', () => {
        expect(findLeaks({'/home/x': 1})).toEqual([{kind: 'path', path: '$ key'}]);
        expect(findLeaks({n: [1, {m: 'token'}]})).toEqual([{kind: 'key', path: '$.n[1].m'}]);
    });

    test('the refusal names the kind and the path, never the text', () => {
        expect(() => assertPublicSafe({x: 'box.example.lan'})).toThrow('not public-safe: host at $.x');
        try {
            assertPublicSafe({x: 'opsbrain at box.example.lan'}, {denyHashes: DENIED});
        } catch (err) {
            expect(err.message).not.toMatch(/opsbrain|example/);
        }
    });

    test.each([
        'https://github.com/gitchrisqueen/trading-app/blob/master/docs/reports/2026-12-05-go-no-go-verdict.md',
        'https://gitchrisqueen.github.io/trading-app/',
        'test.deribit.com and www.deribit.com',
        'see docs/go-no-go/forward-test-carry-testnet.md',
        'dashboard.json, app.js and report.md',
        'Judged once at the end; no early stop for success.',
        '#420 T28b: pre-registration of the futures test (docs; must merge before any data is read)',
        'e.g. 0.05 a year, 1.5 BTC',
        'BTC-PERPETUAL',
        'forward-test-carry-testnet-and-the-go-no-go-verdict-report',
        '2026-12-09T08:00:00Z',
    ])('an allowed value passes: %j', (text) => {
        expect(findLeaks({text, n: 0.1752000000000004, ok: true, none: null}, {denyHashes: DENIED})).toEqual([]);
    });

    test('a host name with no dot passes the host rule: the denylist must hold it', () => {
        expect(kinds('builder01')).toEqual([]);
        expect(kinds('builder01', {denyHashes: [sha256('builder01')]})).toEqual(['denied']);
    });

    test('the denylist file format', () => {
        expect(parseDenylist(`# comment\n\n${'a'.repeat(64)}\n  ${'b'.repeat(64)}  \n`))
            .toEqual(['a'.repeat(64), 'b'.repeat(64)]);
        expect(() => parseDenylist('# c\nnot-a-hash\n')).toThrow('denylist line 2');
        expect(() => parseDenylist('A'.repeat(64))).toThrow('lowercase sha256');
    });

    test('the denied-term candidates include every substring of 3 to 64 characters, separators folded', () => {
        const c = candidates('Pre/acct-holder7_x yy');
        ['acct-holder7', 'holder7', 'acct', 'pre/acct-holder7_x', 'olde'].forEach((t) => expect(c.has(t)).toBe(true));
        expect(c.has('acctholder7')).toBe(true);
        expect(c.has('ab')).toBe(false);
    });

    test('the committed sample data file is public-safe', () => {
        const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'site', 'data', 'dashboard.sample.json'),
            'utf8'));
        expect(findLeaks(sample)).toEqual([]);
    });
});
