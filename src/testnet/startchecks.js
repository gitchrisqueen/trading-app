/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry shadow's start checks (issue #405), each a pure function that returns `{ok, reason}`. The script
 * (scripts/testnet/carry-shadow.js) runs them in the order START_CHECKS lists and stops at the first refusal:
 *
 *   order host   CARRY_SHADOW_ORDER_HOST is exactly `test.deribit.com`, and the live gate calls it the test network;
 *   market host  CARRY_SHADOW_MARKET_HOST is exactly `www.deribit.com` (public data only: it never gets the key);
 *   key          CARRY_SHADOW_CLIENT_ID and CARRY_SHADOW_CLIENT_SECRET are set (their values are never printed);
 *   clock        the main market's clock (public/get_time) is within 5 s of the host's;
 *   test-network clock  the test network's clock is within 5 s of the host's too (issue #406);
 *   account      private/get_account_summary on the test network names a sub-account whose name is
 *                CARRY_SHADOW_ACCOUNT.
 *
 * Hosts are compared as strings: no case folding, no port, no trailing dot, no scheme, so every lookalike is refused.
 */

const {checkLiveGate} = require('../engine/livegate');
const {MARKET_HOST} = require('../forward/publicreader');

const START_CHECKS = Object.freeze(['order host', 'market host', 'key', 'clock', 'test-network clock',
    'account']);
const ORDER_HOST = 'test.deribit.com';
const CLOCK_TOLERANCE_MS = 5000;

const ok = (extra) => Object.assign({ok: true}, extra);
const no = (reason) => ({ok: false, reason});

function checkOrderHost(host) {
    // The live gate is asked with an empty environment, so no live-trading setting can make another host pass
    if (host !== ORDER_HOST || !checkLiveGate(host, {}).testnet) {
        return no(`the order host ${JSON.stringify(host)} must be exactly ${ORDER_HOST}`);
    }
    return ok();
}

function checkMarketHost(host) {
    if (host !== MARKET_HOST) {
        return no(`the market host ${JSON.stringify(host)} must be exactly ${MARKET_HOST}`);
    }
    return ok();
}

function checkKey(env) {
    for (const name of ['CARRY_SHADOW_CLIENT_ID', 'CARRY_SHADOW_CLIENT_SECRET']) {
        const v = env[name];
        if (typeof v !== 'string' || v === '' || /\s/.test(v)) {
            return no(`${name} is unset, empty or holds white space`);
        }
    }
    return ok();
}

/** The exchange's clock against the host's, measured at the midpoint of the request. */
function checkClock({serverMs, before, after}) {
    if (!Number.isFinite(serverMs)) {
        return no(`public/get_time gave no time (${JSON.stringify(serverMs)})`);
    }
    const offsetMs = serverMs - (before + after) / 2;
    if (Math.abs(offsetMs) > CLOCK_TOLERANCE_MS) {
        return Object.assign(no(`the host clock is ${offsetMs} ms from the exchange's, more than ` +
            `${CLOCK_TOLERANCE_MS} ms`), {offsetMs});
    }
    return ok({offsetMs});
}

/** The key's account is the expected sub-account. Names are not printed. */
function checkAccount(summary, expected) {
    if (typeof expected !== 'string' || expected === '') {
        return no('CARRY_SHADOW_ACCOUNT is unset');
    }
    if (!summary || summary.type !== 'subaccount') {
        return no('the key\'s account is not a sub-account');
    }
    if (summary.username !== expected) {
        return no('the key\'s sub-account is not the one CARRY_SHADOW_ACCOUNT names');
    }
    return ok();
}

module.exports = {START_CHECKS, ORDER_HOST, MARKET_HOST, CLOCK_TOLERANCE_MS, checkOrderHost, checkMarketHost,
    checkKey, checkClock, checkAccount};
