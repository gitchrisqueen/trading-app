/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The SYNTHETIC calendar overlay of the tests (issue #571, docs/cme-sessions.md "Private calendar overlay"). Its dates,
// close minutes and reasons are invented for the tests; none is a real CME session close. The real overlay is kept
// with the real dataset and in the private records store, outside the repo, and no test reads it.
// setupTests.js points FUTURES_OVERLAY_TEST_RECORDS (honoured only in a Jest run) at SYNTHETIC_RECORDS: a folder with a
// synthetic salt and a records hash file whose line for calendar-overlay.json is this overlay's salted digest, so a
// synthetic dataset that carries this overlay passes the check. Its salt is the SALT of records-store.js, so a
// synthetic store named in a test (which takes the salt from the store) checks against the same digest.
'use strict';

const fs = require('fs');
const path = require('path');
const records = require('../../src/backtest/recordsstore');
const {makeStore, addSalt, SALT} = require('./records-store');

const SYNTHETIC_OVERLAY = path.join(__dirname, 'calendar-overlay.synthetic.json');
const SYNTHETIC_RECORDS = path.join(__dirname, 'overlay-records');

/** Copy the synthetic overlay into a synthetic dataset directory, as `calendar-overlay.json`. */
function writeSyntheticOverlay(dataset) {
    fs.copyFileSync(SYNTHETIC_OVERLAY, path.join(dataset, 'calendar-overlay.json'));
}

/** A synthetic records store (a temporary git repository, mode 0700, with the synthetic salt of records-store.js). */
const syntheticStore = () => addSalt(makeStore());

/**
 * Write a records hash file at `hashFile` whose line for calendar-overlay.json is the salted digest of `bytes` with
 * the synthetic salt; returns the options loadCalendarOverlay takes for that store and file.
 */
function recordOverlay(store, hashFile, bytes) {
    const entries = new Map([['calendar-overlay.json', records.saltedDigest(SALT, bytes)]]);
    fs.writeFileSync(hashFile, records.renderHashFile({head: '0'.repeat(40), entries}));
    return {recordsDir: store, hashFile};
}

module.exports = {SYNTHETIC_OVERLAY, SYNTHETIC_RECORDS, writeSyntheticOverlay, syntheticStore, recordOverlay};
