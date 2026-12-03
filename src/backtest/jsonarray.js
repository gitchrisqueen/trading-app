/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * JSON text of a large array, a piece at a time. A multi-year run that holds a position books a funding row on every
 * 1-minute bar, and its ledger's JSON text (several hundred MB) is longer than the longest string V8 can build, so
 * `JSON.stringify(ledger)` fails with "Invalid string length". These helpers produce and hash exactly the bytes
 * `JSON.stringify(array)` would, element by element, and read them back the same way, so every file and hash is
 * unchanged for runs that fit in one string.
 */

const fs = require('fs');
const crypto = require('crypto');

/** The JSON text of one array element, as JSON.stringify writes it inside an array. */
function elementText(value) {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
}

/** Call `emit` with the pieces of `JSON.stringify(array)`, in order. */
function eachPiece(array, emit, batch = 10000) {
    emit('[');
    for (let i = 0; i < array.length; i += batch) {
        const end = Math.min(i + batch, array.length);
        const parts = [];
        for (let k = i; k < end; k++) {
            parts.push(elementText(array[k]));
        }
        emit((i > 0 ? ',' : '') + parts.join(','));
    }
    emit(']');
}

/** sha256 of `JSON.stringify(array)`, without building the string. */
function hashJsonArray(array) {
    const hash = crypto.createHash('sha256');
    eachPiece(array, (piece) => hash.update(piece));
    return hash.digest('hex');
}

/** Write `JSON.stringify(array) + suffix` to `file`, without building the string. */
function writeJsonArray(file, array, suffix = '\n') {
    const fd = fs.openSync(file, 'w');
    try {
        eachPiece(array, (piece) => fs.writeSync(fd, piece));
        fs.writeSync(fd, suffix);
    } finally {
        fs.closeSync(fd);
    }
}

const CHUNK_BYTES = 1 << 20;
const isSpace = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;

/**
 * The elements of a file that holds one JSON array (optionally followed by white space), one at a time, read in
 * pieces of `chunkBytes`: the file is never held as one string or one buffer, and the array is never built. An
 * element is parsed when its last byte has been read, so a consumer that keeps only what it needs holds only that.
 * A malformed file throws after the elements before the fault have been given.
 * @param {string} file
 * @param {number} [chunkBytes]  bytes read at a time (tests use tiny values to cross an element in every place)
 * @returns {Generator<*>}
 */
function* jsonArrayElements(file, chunkBytes = CHUNK_BYTES) {
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.allocUnsafe(chunkBytes);
        let phase = 0;                                        // 0 before the '[', 1 inside the array, 2 after it
        let depth = 0;
        let inString = false;
        let escaped = false;
        let commas = 0;
        let carry = [];                                       // bytes of the element in progress from earlier reads
        const text = (from, to) => {
            const out = Buffer.concat(carry.concat([buf.subarray(from, to)])).toString('utf8');
            carry = [];
            return out;
        };
        for (let n = fs.readSync(fd, buf, 0, chunkBytes, null); n > 0; n = fs.readSync(fd, buf, 0, chunkBytes, null)) {
            let start = 0;
            for (let i = 0; i < n; i++) {
                const b = buf[i];
                if (phase === 0) {
                    if (isSpace(b)) continue;
                    if (b !== 0x5b) throw new SyntaxError('expected a JSON array');
                    phase = 1;
                    depth = 1;
                    start = i + 1;
                } else if (phase === 2) {
                    if (!isSpace(b)) throw new SyntaxError('unexpected text after the JSON array');
                } else if (inString) {
                    if (escaped) escaped = false;
                    else if (b === 0x5c) escaped = true;
                    else if (b === 0x22) inString = false;
                } else if (b === 0x22) {
                    inString = true;
                } else if (b === 0x5b || b === 0x7b) {
                    depth++;
                } else if (b === 0x5d || b === 0x7d) {
                    depth--;
                    if (depth === 0) {
                        const last = text(start, i);
                        phase = 2;
                        if (last.trim() !== '' || commas > 0) yield JSON.parse(last);
                    }
                } else if (b === 0x2c && depth === 1) {
                    commas++;
                    const element = text(start, i);
                    start = i + 1;
                    yield JSON.parse(element);
                }
            }
            if (phase === 1) {
                carry.push(Buffer.from(buf.subarray(start, n)));      // a copy: the buffer is read into again
            }
        }
        if (phase === 0) throw new SyntaxError('expected a JSON array');
        if (phase === 1) throw new SyntaxError('unterminated JSON array');
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Parse a file that holds one JSON array (optionally followed by white space), element by element.
 * @returns {Array}
 */
function readJsonArray(file) {
    return Array.from(jsonArrayElements(file));
}

/** sha256 of `JSON.stringify(array)`, built up one element at a time as the elements arrive. */
class JsonArrayHasher {
    constructor() {
        this.hash = crypto.createHash('sha256');
        this.hash.update('[');
        this.count = 0;
    }

    add(value) {
        this.hash.update((this.count++ > 0 ? ',' : '') + elementText(value));
    }

    digest() {
        this.hash.update(']');
        return this.hash.digest('hex');
    }
}

module.exports = {hashJsonArray, writeJsonArray, readJsonArray, jsonArrayElements, JsonArrayHasher};
