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

/**
 * Parse a file that holds one JSON array (optionally followed by white space), element by element.
 * @returns {Array}
 */
function readJsonArray(file) {
    const buf = fs.readFileSync(file);
    const isSpace = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
    let i = 0;
    while (i < buf.length && isSpace(buf[i])) i++;
    if (buf[i] !== 0x5b) {
        throw new SyntaxError('expected a JSON array');
    }
    const out = [];
    let depth = 0;
    let inString = false;
    let start = i + 1;
    let end = -1;
    for (; i < buf.length; i++) {
        const b = buf[i];
        if (inString) {
            if (b === 0x5c) i++;                              // skip the escaped byte
            else if (b === 0x22) inString = false;
            continue;
        }
        if (b === 0x22) {
            inString = true;
        } else if (b === 0x5b || b === 0x7b) {
            depth++;
        } else if (b === 0x5d || b === 0x7d) {
            depth--;
            if (depth === 0) {
                end = i;
                break;
            }
        } else if (b === 0x2c && depth === 1) {
            out.push(JSON.parse(buf.toString('utf8', start, i)));
            start = i + 1;
        }
    }
    if (end < 0) {
        throw new SyntaxError('unterminated JSON array');
    }
    if (buf.toString('utf8', start, end).trim() !== '' || out.length > 0) {
        out.push(JSON.parse(buf.toString('utf8', start, end)));
    }
    for (let k = end + 1; k < buf.length; k++) {
        if (!isSpace(buf[k])) {
            throw new SyntaxError('unexpected text after the JSON array');
        }
    }
    return out;
}

module.exports = {hashJsonArray, writeJsonArray, readJsonArray};
