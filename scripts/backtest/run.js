#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Run one backtest from a config file and write its outputs to runs/<run id>/. See docs/backtest.md.
 *
 *   npm run backtest -- --config path/to/config.json [--out runs] [--run-id name] [--quiet]
 *
 * Backtest only: the simulated broker places no real orders and nothing talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

const HistoricalDataConnector = require('../../src/backtest/historicalconnector');
const {runBacktest, resolveTimeframes, warmupStart, hashJson} = require('../../src/backtest/runner');

const MINUTE_MS = 60000;
const BROKER_KEYS = ['fillRule', 'penetrateTicks', 'slippageTicks', 'sameBarMode', 'restingGapFill', 'makerFee',
    'takerFee', 'fundingRate8h'];

function usage() {
    return 'Usage: npm run backtest -- --config <file.json> [--out <dir>] [--run-id <name>] [--quiet]';
}

function parseArgs(argv) {
    const args = {out: 'runs', quiet: false};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--config') args.config = argv[++i];
        else if (a === '--out') args.out = argv[++i];
        else if (a === '--run-id') args.runId = argv[++i];
        else if (a === '--quiet') args.quiet = true;
        else if (a === '--help' || a === '-h') args.help = true;
        else throw new Error(`Unknown argument ${a}. ${usage()}`);
    }
    return args;
}

/** Epoch ms from an ISO date ("2024-01-01"), a date-time with Z or an offset, or epoch ms. */
function parseTime(value, label) {
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(ms) || ms % MINUTE_MS !== 0) {
        throw new Error(`Config ${label} must be a UTC date, a date-time on a whole minute, or epoch ms`);
    }
    if (typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(value) && !/(Z|[+-]\d{2}:\d{2})$/.test(value)) {
        throw new Error(`Config ${label} must name its time zone (Z or an offset), or be a date only`);
    }
    return ms;
}

/**
 * Validate a config object and fill in defaults.
 * @returns {Object} the normalised config that the run uses and hashes
 */
function normaliseConfig(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('Config must be a JSON object');
    const known = ['instrument', 'venue', 'data', 'from', 'to', 'timeframes', 'broker', 'startingEquityBTC'];
    for (const key of Object.keys(raw)) {
        if (!known.includes(key)) throw new Error(`Unknown config key ${key}`);
    }
    if (!raw.data || typeof raw.data.manifest !== 'string') throw new Error('Config data.manifest is required');
    const venue = raw.venue || 'deribit';
    if (!HistoricalDataConnector.VENUES[venue]) throw new Error(`Unknown venue ${venue}`);
    const from = parseTime(raw.from, 'from');
    const to = parseTime(raw.to, 'to');
    if (!(from < to)) throw new Error('Config from must be before to');
    const broker = Object.assign({}, raw.broker || {});
    for (const key of Object.keys(broker)) {
        if (!BROKER_KEYS.includes(key)) throw new Error(`Unknown broker setting ${key}`);
    }
    const equity = raw.startingEquityBTC === undefined ? 1 : raw.startingEquityBTC;
    if (!(typeof equity === 'number' && equity > 0)) throw new Error('Config startingEquityBTC must be above 0');
    return {
        instrument: raw.instrument || 'BTC-PERPETUAL',
        venue: venue,
        data: {manifest: raw.data.manifest},
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        timeframes: resolveTimeframes(raw.timeframes || 'daily'),
        broker: broker,
        startingEquityBTC: equity,
    };
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function gitState() {
    const opts = {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']};
    try {
        const commit = execFileSync('git', ['rev-parse', 'HEAD'], opts).trim();
        const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], opts).trim() !== '';
        return {commit, dirty};
    } catch (e) {
        return {commit: null, dirty: null};
    }
}

/** Data provenance: the manifest's sha256 and the sha256 of every CSV file the run loaded. */
function dataHashes(manifestPath, loadedFiles) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const files = {};
    for (const name of loadedFiles) {
        files[name] = manifest.files[name].sha256;
    }
    return {manifest: manifestPath, manifest_sha256: sha256File(manifestPath), files: files};
}

function defaultRunId(configHash) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    return `${stamp}-${configHash.slice(0, 8)}`;
}

/**
 * Run a backtest from a normalised config and write runs/<id>/.
 * @returns {Promise<{dir: string, manifest: Object}>}
 */
async function runFromConfig(config, {out = 'runs', runId, log = () => {}, evalDir} = {}) {
    const configHash = hashJson(config);
    const replayFrom = Date.parse(config.from);
    const replayTo = Date.parse(config.to);
    const venue = HistoricalDataConnector.VENUES[config.venue];
    const loadFrom = warmupStart(replayFrom, config.timeframes, venue);

    const started = process.hrtime.bigint();
    const connector = new HistoricalDataConnector({
        instrument: config.instrument,
        venue: venue,
        timeframes: [config.timeframes.HTF, config.timeframes.ITF, config.timeframes.LTF],
        replayFrom: replayFrom,
        data: {manifestPath: config.data.manifest, from: loadFrom, to: replayTo},
        holdout: {purpose: 'research'},
        evalDir: evalDir,
        broker: Object.assign({}, config.broker, {depositBTC: config.startingEquityBTC}),
    });
    if (connector.dataStart > loadFrom) {
        throw new HistoricalDataConnector.WarmupError(`Warm-up data too short: the run needs 1-minute data from ` +
            `${new Date(loadFrom).toISOString()}, the data starts at ` +
            `${Number.isFinite(connector.dataStart) ? new Date(connector.dataStart).toISOString() : 'nowhere'}`);
    }
    const loaded = process.hrtime.bigint();
    log(`Loaded ${connector.store.length} 1-minute bars (warm-up from ${new Date(loadFrom).toISOString()})`);

    let lastLog = 0;
    const result = await runBacktest({
        connector: connector,
        timeframes: config.timeframes,
        replayTo: replayTo,
        onBar: ({index}) => {
            if (index - lastLog >= 10000) {
                lastLog = index;
                log(`Replayed ${index} bars`);
            }
        },
    });
    const finished = process.hrtime.bigint();

    const id = runId || defaultRunId(configHash);
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('Run id may hold only letters, digits, ".", "_" and "-"');
    const dir = path.join(out, id);
    fs.mkdirSync(dir, {recursive: true});

    const ledgerText = JSON.stringify(result.ledger);
    fs.writeFileSync(path.join(dir, 'ledger.json'), ledgerText + '\n');
    fs.writeFileSync(path.join(dir, 'requests.json'), JSON.stringify(result.requests) + '\n');

    const fills = result.ledger.filter(e => e.type === 'fill').length;
    const replaySeconds = Number(finished - loaded) / 1e9;
    const manifest = {
        run_id: id,
        created_at: new Date().toISOString(),
        config: config,
        config_sha256: configHash,
        data: Object.assign(dataHashes(config.data.manifest, connector.store.meta.files), {
            loaded_from: new Date(loadFrom).toISOString(),
            bars_loaded: connector.store.length,
            manifest_gaps: connector.store.meta.manifestGaps,
        }),
        git: gitState(),
        ledger_sha256: result.ledgerHash,
        summary: {
            bars_replayed: result.barsReplayed,
            order_requests: result.requests.filter(r => r.method === 'placeOrder').length,
            fills: fills,
            account: result.account,
        },
        timing: {
            load_seconds: Number(loaded - started) / 1e9,
            replay_seconds: replaySeconds,
            bars_per_second: replaySeconds > 0 ? result.barsReplayed / replaySeconds : null,
        },
        decisions: 'The engine exposes no decision list; requests.json holds every order call it made.',
    };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return {dir, manifest, result};
}

async function main(argv) {
    const args = parseArgs(argv);
    if (args.help) {
        console.log(usage());
        return 0;
    }
    if (!args.config) throw new Error(usage());
    const config = normaliseConfig(JSON.parse(fs.readFileSync(args.config, 'utf8')));
    const log = args.quiet ? () => {} : (m) => console.log(`[backtest] ${m}`);
    const {dir, manifest} = await runFromConfig(config, {out: args.out, runId: args.runId, log});
    console.log(`[backtest] Wrote ${dir}: ${manifest.summary.bars_replayed} bars, ${manifest.summary.fills} fills, ` +
        `ledger sha256 ${manifest.ledger_sha256}`);
    return 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error) => {
            console.error(`[backtest] ${error.name || 'Error'}: ${error.message}`);
            process.exit(1);
        }
    );
}

module.exports = {main, parseArgs, normaliseConfig, runFromConfig, parseTime};
