/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The live-trading gate (task T24, docs/risk-limits.md). Orders may go to Deribit's test network with no setting.
// Any other host takes two settings, both exact: ALLOW_LIVE_TRADING holding the value ALLOW_VALUE below, and
// LIVE_TRADING_HOST holding that host. Checked at start-up (src/app.js refuses to start and exits non-zero) and
// again by the Deribit connector before every order it sends. Nothing in this repository sets either variable.

const fs = require('fs');
const path = require('path');

/** Deribit's test network. Orders to it need no setting. */
const TESTNET_HOSTS = Object.freeze(['test.deribit.com']);
/** The value ALLOW_LIVE_TRADING must hold, exactly. */
const ALLOW_VALUE = 'yes-i-understand';
const ALLOW_VAR = 'ALLOW_LIVE_TRADING';
const HOST_VAR = 'LIVE_TRADING_HOST';

/**
 * The host of an API URL or host name, lower case, without scheme, credentials, port, path or a trailing dot.
 * '' when there is none.
 * @param {*} url
 * @returns {string}
 */
function normalizeHost(url) {
    if (typeof url !== 'string') {
        return '';
    }
    // Strict on purpose: anything that a URL parser could read as another host (credentials with '@', a backslash,
    // a path, a query, whitespace) is no host at all, and no host is refused. Only an optional http(s) or ws(s)
    // scheme, a host name, an optional port and an optional trailing '/' are accepted.
    const m = /^(?:(?:https?|wss?):\/\/)?([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\.?(?::\d{1,5})?\/?$/.exec(
        url.trim().toLowerCase());
    return m && !m[1].includes('..') ? m[1] : '';
}

/**
 * Decide whether orders may go to `apiUrl`. Never throws.
 * @param {string} apiUrl - the Deribit API URL or host (DERIBIT_API_URL)
 * @param {Object} [env] - the environment (default process.env)
 * @returns {{allowed: boolean, host: string, testnet: boolean, message: string}} message names no secret
 */
function checkLiveGate(apiUrl, env = process.env) {
    const host = normalizeHost(apiUrl);
    if (!host) {
        return {allowed: false, host: host, testnet: false,
            message: 'Live gate: no API host is set, so the venue is unknown. Refusing to trade.'};
    }
    if (TESTNET_HOSTS.includes(host)) {
        return {allowed: true, host: host, testnet: true,
            message: `Live gate: host ${host} is Deribit's test network. Orders allowed (no real funds).`};
    }
    const allow = env ? env[ALLOW_VAR] : undefined;
    const confirmed = env ? normalizeHost(env[HOST_VAR]) : '';
    if (allow !== ALLOW_VALUE) {
        return {allowed: false, host: host, testnet: false,
            message: `Live gate: host ${host} is not Deribit's test network and ${ALLOW_VAR} is not set to` +
                ` the required value. Refusing to trade. Live trading is the owner's decision (docs/risk-limits.md).`};
    }
    if (confirmed !== host) {
        return {allowed: false, host: host, testnet: false,
            message: `Live gate: host ${host} is not Deribit's test network and ${HOST_VAR}` +
                ` ${confirmed ? `names a different host (${confirmed})` : 'is not set'}. Refusing to trade.`};
    }
    return {allowed: true, host: host, testnet: false,
        message: `Live gate: LIVE TRADING with real funds on ${host}: ${ALLOW_VAR} and ${HOST_VAR} are both set.`};
}

/**
 * Throws the gate's message unless orders may go to `apiUrl`.
 * @param {string} apiUrl
 * @param {Object} [env]
 * @returns {{allowed: boolean, host: string, testnet: boolean, message: string}}
 */
function assertLiveGate(apiUrl, env = process.env) {
    const result = checkLiveGate(apiUrl, env);
    if (!result.allowed) {
        throw new Error(result.message);
    }
    return result;
}

/**
 * Every start-up check of a live (exchange-connected) run, in one place so it can be tested: the live gate, and a
 * risk state file (outside the repository) so a restart cannot reset a halt or a limit. Never throws.
 * @param {Object} o
 * @param {string} o.apiUrl - DERIBIT_API_URL
 * @param {string} [o.riskStateFile] - RISK_STATE_FILE
 * @param {Object} [o.env]
 * @param {function(string): void} [o.assertStatePath] - throws when the path is not allowed
 * @returns {{refusal: (string|null), gate: Object}} refusal: why the run may not start, or null
 */
function startupRefusal({apiUrl, riskStateFile, killSwitchFile, env = process.env, assertStatePath,
    checkWritableDir = defaultCheckWritableDir}) {
    const gate = checkLiveGate(apiUrl, env);
    if (!gate.allowed) {
        return {refusal: gate.message, gate: gate};
    }
    if (!riskStateFile) {
        return {refusal: 'RISK_STATE_FILE is not set: every Deribit start, the test network included, needs a risk' +
            ' state file outside the repository, so a restart cannot reset a halt or a limit (docs/risk-limits.md).',
        gate: gate};
    }
    try {
        if (assertStatePath) {
            assertStatePath(riskStateFile);
        }
        checkWritableDir(path.dirname(riskStateFile));
    } catch (e) {
        return {refusal: `RISK_STATE_FILE: ${e.message}`, gate: gate};
    }
    if (killSwitchFile && !path.isAbsolute(killSwitchFile)) {
        return {refusal: `TRADING_KILL_SWITCH_FILE must be an absolute path; got ${JSON.stringify(killSwitchFile)}`,
            gate: gate};
    }
    return {refusal: null, gate: gate};
}

/** Throws unless `dir` is a directory this process can write. */
function defaultCheckWritableDir(dir) {
    if (!fs.statSync(dir).isDirectory()) {
        throw new Error(`${dir} is not a directory`);
    }
    fs.accessSync(dir, fs.constants.W_OK);
}

/**
 * The start-up line that says whether the kill-switch file is armed, so an operator never finds out at the moment
 * they need it.
 * @param {string} [killSwitchFile]
 * @returns {string}
 */
function killSwitchStatus(killSwitchFile) {
    return killSwitchFile ? `Kill switch file: ${killSwitchFile} (create it to halt the running bot)` :
        'Kill switch file NOT SET (TRADING_KILL_SWITCH_FILE): a running bot cannot be halted by a file';
}

module.exports = {checkLiveGate, assertLiveGate, startupRefusal, killSwitchStatus, normalizeHost, TESTNET_HOSTS,
    ALLOW_VALUE, ALLOW_VAR, HOST_VAR};
