/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry paper runner's start checks (issue #338), each a pure function that returns `{ok, reason}`. The runner
 * (scripts/forward/carry-paper.js) calls them in the order START_CHECKS lists and stops at the first refusal:
 *
 *   a. frozen   the checkout's commit and the runner config's sha256 equal CARRY_FWD_EXPECTED_COMMIT and
 *               CARRY_FWD_CONFIG_SHA256 (OF4 of docs/go-no-go/forward-test-carry-testnet.md);
 *   b. point0   CARRY_FWD_POINT0 is an ISO UTC time at exactly 08:00:00, not before 2026-12-09T08:00:00Z;
 *   c. host     the public host is exactly www.deribit.com;
 *   d. clock    the exchange's clock (public/get_time) is within the tolerance of the host's clock;
 *   e. ledger   the ledger's hash chain verifies, and its POINT0 line is this start's (point 0, attempt, commit,
 *               config hash).
 */

const START_CHECKS = Object.freeze(['frozen', 'point0', 'host', 'clock', 'ledger']);

/** The only host the runner may read from. */
const MARKET_HOST = 'www.deribit.com';

/** Point 0 may not be before this (docs/go-no-go/forward-test-carry-testnet.md, section 3.1). */
const EARLIEST_POINT0 = '2026-12-09T08:00:00Z';

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const POINT0_FORMAT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.000)?Z$/;

/** OF4's value for each frozen item the start check and the daily check name (section 3.3, the OF4 ALERT text). */
const FROZEN_VALUE = Object.freeze({'commit': 1, 'config sha256': 2, 'package-lock': 3});

const ok = (extra) => Object.assign({ok: true}, extra);
const no = (reason) => ({ok: false, reason});

/** a. The frozen commit and the config's sha256. */
function checkFrozen({expectedCommit, head, expectedSha, configSha}) {
    const e = typeof expectedCommit === 'string' ? expectedCommit.toLowerCase() : '';
    const h = typeof head === 'string' ? head.trim().toLowerCase() : '';
    if (!HEX40.test(e)) {
        return Object.assign(no('CARRY_FWD_EXPECTED_COMMIT is unset or not a 40-character commit'), {which: 'commit'});
    }
    if (h !== e) {
        return Object.assign(no(`the checkout is at ${h || 'an unreadable head'}, not ${e}`), {which: 'commit'});
    }
    const s = typeof expectedSha === 'string' ? expectedSha.toLowerCase() : '';
    if (!HEX64.test(s)) {
        return Object.assign(no('CARRY_FWD_CONFIG_SHA256 is unset or not a sha256'), {which: 'config sha256'});
    }
    if (configSha !== s) {
        return Object.assign(no(`the runner config's sha256 is ${configSha}, not ${s}`), {which: 'config sha256'});
    }
    return ok();
}

/** b. CARRY_FWD_POINT0. */
function checkPoint0(value) {
    if (value === undefined || value === null || value === '') {
        return no('CARRY_FWD_POINT0 is unset');
    }
    const m = typeof value === 'string' ? POINT0_FORMAT.exec(value) : null;
    const ms = m ? Date.parse(value) : NaN;
    // A date that does not exist (2026-02-30) parses to another day: refuse it
    if (!m || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) {
        return no(`${JSON.stringify(value)} is not an ISO UTC time such as ${EARLIEST_POINT0}`);
    }
    if (m[4] !== '08' || m[5] !== '00' || m[6] !== '00') {
        return no(`${value} is not exactly 08:00:00 UTC`);
    }
    if (ms < Date.parse(EARLIEST_POINT0)) {
        return no(`${value} is before ${EARLIEST_POINT0}`);
    }
    return ok({ms});
}

/** c. The host, compared as a string: no case folding, no port, no trailing dot, no scheme. */
function checkHost(host) {
    if (host !== MARKET_HOST) {
        return no(`the market host ${JSON.stringify(host)} must be exactly ${MARKET_HOST}`);
    }
    return ok();
}

/** d. The exchange's clock against the host's, measured at the midpoint of the request. */
function checkClock({serverMs, before, after, toleranceMs}) {
    if (!Number.isFinite(serverMs)) {
        return no(`public/get_time gave no time (${JSON.stringify(serverMs)})`);
    }
    const local = (before + after) / 2;
    const offsetMs = serverMs - local;
    if (Math.abs(offsetMs) > toleranceMs) {
        return Object.assign(no(`the host clock is ${offsetMs} ms from the exchange's, more than ${toleranceMs} ms`),
            {offsetMs});
    }
    return ok({offsetMs});
}

/**
 * e. The ledger: its chain verifies (section 5.3, `verifyChain()` gives `{ok, lines, headSha256, firstBadSeq}`), and
 * its POINT0 line is this start's: the same point 0, attempt, commit and config hash. A ledger of another point 0 is
 * refused (section 3.1); one of another commit or config is another attempt's.
 */
function checkLedger({chain, firstLine, expected}) {
    if (!chain || chain.ok !== true) {
        const where = chain && Number.isInteger(chain.firstBadSeq) ? ` at seq ${chain.firstBadSeq}` : '';
        return no(`the hash chain does not verify${where}`);
    }
    if (!firstLine || firstLine.kind !== 'point0') {
        return no('the ledger\'s first line is not a POINT0 line');
    }
    if (firstLine.point0Ms !== expected.point0Ms) {
        return no(`point 0 ${expected.point0} differs from the ledger's POINT0 line (${JSON.stringify(
            firstLine.point0)})`);
    }
    for (const key of ['attemptId', 'commit', 'configSha256']) {
        if (firstLine[key] !== expected[key]) {
            return no(`the ledger's POINT0 line has ${key} ${JSON.stringify(firstLine[key])}, this start ` +
                `${JSON.stringify(expected[key])}`);
        }
    }
    return ok();
}

module.exports = {START_CHECKS, MARKET_HOST, EARLIEST_POINT0, FROZEN_VALUE, checkFrozen, checkPoint0, checkHost,
    checkClock, checkLedger};
