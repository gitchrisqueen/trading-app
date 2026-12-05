/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The data build's modules the carry paper runner loads by default (section 5.3 of
 * docs/go-no-go/forward-test-carry-testnet.md): the public data reader (#343), the ledger and the paper-account
 * module (#345). Each is loaded only when the runner starts, by a literal `require`, so the never-orders proof
 * (__tests__/forward.carry-paper-never-orders.unit.test.js) walks each module as soon as its file exists.
 *
 * All three have merged (PRs #347, #348 and #350). If a checkout lacks one, loading it throws, and the runner refuses
 * to start with one ALERT line.
 */

/** The paths, from the repository root, of the modules below. The never-orders proof reads this list. */
const MODULE_PATHS = Object.freeze({
    reader: 'src/forward/publicreader.js',
    ledger: 'src/forward/ledger.js',
    paperAccount: 'src/forward/paperaccount.js',
});

/** The issue that builds each module. */
const MODULE_ISSUES = Object.freeze({reader: '#343', ledger: '#345', paperAccount: '#345'});

function notLanded(name, err) {
    const e = new Error(`the ${name} module ${MODULE_PATHS[name]} has not landed (${MODULE_ISSUES[name]}): ` +
        `${err.message.split('\n')[0]}`);
    e.code = 'MODULE_NOT_LANDED';
    return e;
}

/** The public data reader module (#343): exports `createPublicReader` and its limits as constants. */
function readerModule() {
    try {
        return require('../../src/forward/publicreader');
    } catch (err) {
        throw notLanded('reader', err);
    }
}

/** The ledger module (#345): exports `createLedger({dir, point0})` and `openLedger({dir, expectedPoint0})`. */
function ledgerModule() {
    try {
        return require('../../src/forward/ledger');
    } catch (err) {
        throw notLanded('ledger', err);
    }
}

/** The paper-account module (#345): exports the five functions of section 5.3. */
function paperAccountModule() {
    try {
        return require('../../src/forward/paperaccount');
    } catch (err) {
        throw notLanded('paperAccount', err);
    }
}

module.exports = {MODULE_PATHS, MODULE_ISSUES, readerModule, ledgerModule, paperAccountModule};
