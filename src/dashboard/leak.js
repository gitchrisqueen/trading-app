/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The leak rule of the public dashboard (issue #531, contract in #530; docs/dashboard.md). `findLeaks` walks every key
 * and every string of a value and reports each forbidden kind it finds, by kind and JSON path only, never the text.
 * `assertPublicSafe` throws on any hit; the exporter calls it before it writes, and the Pages workflow can call it on
 * the file it is about to publish.
 *
 * Kinds: `host` (a host name other than the four allowed, an IPv4 address, localhost), `email`, `path` (an absolute
 * local path), `key` (a key-like word, a PEM header), `hex` (a run of 32 or more hex digits), `base64` (a long
 * base64-like run), `denied` (a term whose sha256 is on the denylist). The denylist holds the sha256 of each lowercased
 * term, one per line, in the format of a `denylist.sha256` file. Account user names and the internal system name are
 * caught only through it, so the repository never holds those terms. Pure: no I/O.
 */

'use strict';

const crypto = require('crypto');

const ALLOWED_HOSTS = Object.freeze(['github.com', 'gitchrisqueen.github.io', 'test.deribit.com', 'www.deribit.com']);
/** A dotted name whose last label is one of these is a file name, not a host (`report.md`, `dashboard.json`). */
const FILE_EXTENSIONS = Object.freeze(['md', 'json', 'jsonl', 'js', 'html', 'css', 'txt', 'csv', 'log', 'png',
    'svg', 'yml', 'yaml']);
const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const LABEL = /^[a-z0-9-]{1,63}$/;
const EMAIL = /[^\s@]@[^\s@]/;
const PATH = /file:|\/home\/|\/Users\/|\/opt\/|\/tmp\/|\/var\/|\/etc\/|\/root\/|\/srv\/|\/mnt\/|~\/|[A-Za-z]:\\/;
const KEY = /client_id|client_secret|secret|token|password|passwd|api[_-]?key|bearer|private[_ -]?key|-----BEGIN/i;
const HEX = /[0-9a-f]{32,}/i;
const BASE64 = /[A-Za-z0-9+/_-]{40,}={0,2}/g;
const ALNUM = /[A-Za-z0-9]{32,}/;

/** Denied terms are 3 to 64 characters long. */
const MIN_TERM = 3;
const MAX_TERM = 64;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** The sha256 lines of a denylist file's text; `#` comments and blank lines are skipped, anything else is an error. */
function parseDenylist(text) {
    const hashes = [];
    String(text).split('\n').forEach((raw, i) => {
        const line = raw.trim();
        if (line === '' || line.startsWith('#')) {
            return;
        }
        if (!/^[0-9a-f]{64}$/.test(line)) {
            throw new Error(`denylist line ${i + 1} is not a lowercase sha256 in hex`);
        }
        hashes.push(line);
    });
    return hashes;
}

/**
 * The candidate terms of a text, after NFKC folding, removal of zero-width characters and lowercasing: every substring
 * of 3 to 64 characters of each identifier run (`[a-z0-9_.:@/+-]`), as written and with its separators changed to `-`,
 * to `_` and removed, so `a_b`, `a.b` and `ab` cannot hide `a-b`, and a term inside a longer word is still found.
 */
function candidates(text) {
    const norm = text.normalize('NFKC').replace(/[​-‍­﻿]/g, '').toLowerCase();
    const out = new Set();
    for (const token of norm.match(/[a-z0-9_.:@/+-]+/g) || []) {
        const sep = /[_.:@/+-]/g;
        for (const form of new Set([token, token.replace(sep, '-'), token.replace(sep, '_'), token.replace(sep, '')])) {
            for (let a = 0; a + MIN_TERM <= form.length; a++) {
                for (let b = a + MIN_TERM; b <= Math.min(form.length, a + MAX_TERM); b++) {
                    out.add(form.slice(a, b));
                }
            }
        }
    }
    return out;
}

/** The name without its trailing dots (`end.` of a sentence), without a backtracking regex. */
function trimDots(name) {
    let end = name.length;
    while (end > 0 && name[end - 1] === '.') {
        end -= 1;
    }
    return name.slice(0, end);
}

/** True when one dotted name is a host other than the allowed four (`fileOk`: a file extension makes it a file). */
function isHost(name, fileOk) {
    if (name === 'localhost' || IPV4.test(name)) {
        return true;
    }
    const labels = name.split('.');
    const tld = labels[labels.length - 1];
    return !ALLOWED_HOSTS.includes(name) && labels.length >= 2 && labels.every((l) => LABEL.test(l)) &&
        /^[a-z]{2,24}$/.test(tld) && !(fileOk && FILE_EXTENSIONS.includes(tld));
}

/**
 * True when `text` names a host other than the allowed four: the host of a URL, an IPv4 address, `localhost`, or a
 * dotted name such as `box.example.lan` that does not end in a file extension. A host name with no dot cannot be told
 * from a word; such names belong on the denylist.
 */
function hasHost(text) {
    const tokens = text.toLowerCase().split(/[^a-z0-9.:/@-]/).filter(Boolean);
    return tokens.some((token) => {
        const url = token.indexOf('://');
        if (url >= 0) {
            const host = token.slice(url + 3).split(/[/?#]/)[0].replace(/^.*@/, '').replace(/:\d*$/, '');
            return isHost(host, false);
        }
        return token.split(/[/:@]/).map(trimDots).some((part) => isHost(part, true));
    });
}

/** The forbidden kinds in one string. */
function kindsIn(text, denied) {
    const kinds = [];
    if (hasHost(text)) {
        kinds.push('host');
    }
    if (EMAIL.test(text)) {
        kinds.push('email');
    }
    if (PATH.test(text)) {
        kinds.push('path');
    }
    if (KEY.test(text)) {
        kinds.push('key');
    }
    if (HEX.test(text)) {
        kinds.push('hex');
    }
    const mixed = (run) => /[0-9]/.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run);
    if (ALNUM.test(text) || (text.match(BASE64) || []).some(mixed)) {
        kinds.push('base64');
    }
    if (denied.size && [...candidates(text)].some((c) => denied.has(sha256(c)))) {
        kinds.push('denied');
    }
    return kinds;
}

/**
 * Every forbidden value in `value` (keys included).
 * @param {*} value  parsed JSON
 * @param {{denyHashes?: Array<string>}} [options]
 * @returns {Array<{kind: string, path: string}>}
 */
function findLeaks(value, {denyHashes = []} = {}) {
    const denied = new Set(denyHashes);
    const hits = [];
    const visit = (v, where) => {
        if (typeof v === 'string') {
            kindsIn(v, denied).forEach((kind) => hits.push({kind, path: where}));
        } else if (Array.isArray(v)) {
            v.forEach((item, i) => visit(item, `${where}[${i}]`));
        } else if (v !== null && typeof v === 'object') {
            for (const key of Object.keys(v)) {
                kindsIn(key, denied).forEach((kind) => hits.push({kind, path: `${where} key`}));
                visit(v[key], `${where}.${key}`);
            }
        }
    };
    visit(value, '$');
    return hits;
}

/** Throws, naming each kind and path (never the text), when `value` holds anything `findLeaks` reports. */
function assertPublicSafe(value, options) {
    const hits = findLeaks(value, options);
    if (hits.length) {
        throw new Error(`not public-safe: ${hits.map((h) => `${h.kind} at ${h.path}`).join('; ')}`);
    }
    return value;
}

module.exports = {findLeaks, assertPublicSafe, parseDenylist, candidates, ALLOWED_HOSTS, sha256};
