/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Turn a finished run folder (docs/backtest.md) into `tradelog.csv`, `metrics.json` and `report.md`
 * (docs/backtest-metrics.md). Reporting only: no order, no engine, no exchange.
 *
 * Reads `manifest.json`, `ledger.json`, `requests.json` and (when the run wrote it) `decisions.json`. Each must match
 * the sha256 in the manifest (a run from before the hashes were recorded gets a caveat instead), so a report is never
 * made from edited run files. The manifest itself is trusted. The 1-minute bars are
 * read again, through the holdout guard, for the excursions and the end-of-run mark.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HistoricalDataConnector = require('./historicalconnector');
const {buildTradeLog, toCsv, CSV_COLUMNS} = require('./tradelog');
const {computeMetrics} = require('./metrics');
const {computeRiskMetrics, usdView, equityPoints, dailyReturns} = require('./riskmetrics');
const {DAYS_PER_YEAR, closesFromBars, tradeDatePoints} = require('./futuresdaily');
const {hashJsonArray, readJsonArray} = require('./jsonarray');
const {validateSpec} = require('./instruments');
const datedRun = require('./datedrun');
const futuresRun = require('./futuresrun');
const {hasGapSetups, isFirstHourFill} = require('./cmesetups');
const {BTC_DATED} = require('./datedfutures');

const MINUTE_MS = 60000;
// SimBroker's taker rate for a legacy BTC-PERPETUAL config (src/backtest/simbroker.js DEFAULT_TAKER_FEE)
const LEGACY_TAKER_FEE = 0.00035;

function readJson(file, label) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read ${label} (${path.basename(file)}): ${error.message}`);
    }
}

/** Refuse a run file whose sha256 differs from the manifest's; say so when the manifest has no hash for it. */
function checkHash(name, value, expected, caveats) {
    if (expected === undefined) {
        caveats.push(`${name} has no sha256 in the manifest (the run predates it): it is read unverified.`);
        return;
    }
    const actual = crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
    if (actual !== expected) {
        throw new Error(`${name} does not match the manifest: sha256 ${actual}, manifest ${expected}. ` +
            `No report is made from an edited run file.`);
    }
}

/** The instrument's contract type and settlement currency from the venue config. */
function resolveSpec(config, venues = HistoricalDataConnector.VENUES) {
    if (config.cmeFutures) {                                   // a CME futures root (futuresrun.js): linear, USD
        const own = futuresRun.runSpec(config.cmeFutures.root);
        return {name: own.name, inverse: false, settlementCurrency: 'USD', takerFee: 0};
    }
    if (config.datedFutures) {                                 // the continuous dated-futures series (datedrun.js)
        return {name: datedRun.INSTRUMENT, inverse: true, settlementCurrency: 'BTC', takerFee: BTC_DATED.takerFee};
    }
    if (config.instrumentSpec) {                               // a run given its own spec (V01c), e.g. ETH-PERPETUAL
        const own = validateSpec(config.instrumentSpec, 'run config instrumentSpec');
        return {name: own.name, inverse: own.inverse, settlementCurrency: own.settlementCurrency,
            takerFee: own.takerFee};
    }
    const venue = venues[config.venue];
    const inst = venue && venue.instruments.find(i => i.name === config.instrument);
    if (!inst) {
        throw new Error(`Run config names instrument ${config.instrument} on venue ${config.venue}, which this ` +
            `version does not list`);
    }
    if (typeof inst.inverse === 'boolean' && inst.settlementCurrency) {
        return {name: inst.name, inverse: inst.inverse, settlementCurrency: inst.settlementCurrency,
            takerFee: inst.takerFee};
    }
    if (inst.name === 'BTC-PERPETUAL') {                       // the legacy config: inverse, settled in BTC
        return {name: inst.name, inverse: true, settlementCurrency: 'BTC'};
    }
    throw new Error(`Instrument ${inst.name} has no contract type in the venue config`);
}

function takerFeeRate(config, spec) {
    const own = config.broker && config.broker.takerFee;
    if (typeof own === 'number') {
        return own;
    }
    if (own && typeof own === 'object' && typeof own[spec.name] === 'number') {
        return own[spec.name];
    }
    return typeof spec.takerFee === 'number' ? spec.takerFee : LEGACY_TAKER_FEE;
}

const fmt = (x, d = 3) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));
const pct = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : (x * 100).toFixed(d) + '%');

/** One row of the metrics table: figure, value, sample size, note. */
function row(name, value, n, note = '') {
    return `| ${name} | ${value} | ${n} | ${note} |`;
}

function metricRows(m) {
    if (m.sample.trades === 0) {
        return ['| (no trades) | n/a | 0 | No metric is defined without trades |'];
    }
    const e = m.expectancy_r;
    const ci = e.bootstrap_ci95 ? `[${fmt(e.bootstrap_ci95[0])}, ${fmt(e.bootstrap_ci95[1])}]` : 'n/a';
    const mde = m.min_detectable_edge_r;
    const dd = m.max_drawdown_pct.map(d => `${fmt(d.max_drawdown_pct, 1)}% at ${pct(d.risk_fraction, 2)} risk` +
        (d.ruined ? ' (ruined)' : '')).join('; ');
    const pf = m.profit_factor;
    return [
        row('Trades with an R multiple', m.sample.trades, m.sample.trades, `${m.exclusions.trades_excluded} excluded`),
        row('Win rate', pct(m.win_rate.value), m.win_rate.n, `${m.win_rate.wins} wins, ${m.win_rate.losses} losses, ` +
            `${m.win_rate.breakeven} breakeven; 95% Wilson ${pct(m.win_rate.ci95_wilson[0])} to ` +
            `${pct(m.win_rate.ci95_wilson[1])}`),
        row('Expectancy (mean R)', fmt(e.value), e.n, `total ${fmt(e.total_r, 2)} R; standard error ` +
            `${fmt(e.standard_error)}`),
        row('95% block-bootstrap interval of mean R', ci, e.n, e.bootstrap_reason ||
            `${e.bootstrap_blocks} weekly blocks, ${e.bootstrap_reps} draws, seed ${e.bootstrap_seed}` +
            (e.ci_reliable ? '' : `; not reliable: ${e.ci_reliable_reason}`)),
        row('Median R', fmt(m.median_r.value), m.median_r.n),
        row('Profit factor', pf.value === null ? `n/a (${pf.reason})` : fmt(pf.value, 2), pf.n,
            `gross profit ${fmt(pf.gross_profit_r, 2)} R, gross loss ${fmt(pf.gross_loss_r, 2)} R`),
        row('Average win (R)', fmt(m.average_win_r.value), m.average_win_r.n),
        row('Average loss (R)', fmt(m.average_loss_r.value), m.average_loss_r.n),
        row('Max drawdown (R)', fmt(m.max_drawdown_r.value, 2), m.max_drawdown_r.n, 'cumulative R, closed trades'),
        row('Max drawdown (% of equity)', dd, m.sample.trades, 'fixed fraction of equity risked per trade'),
        row('Longest losing streak', m.longest_losing_streak.value, m.longest_losing_streak.n, 'trades with R <= 0'),
        row('Exposure', pct(m.exposure.value), m.exposure.n, 'share of the replay window in a position'),
        row('Trades per month', fmt(m.trades_per_month.value, 2), m.trades_per_month.n, 'all trades in the log'),
        row('Best year share of total R', m.best_year_share_of_total_r.value === null ?
            `n/a (${m.best_year_share_of_total_r.reason})` : `${pct(m.best_year_share_of_total_r.value)} ` +
            `(${m.best_year_share_of_total_r.year})`, m.best_year_share_of_total_r.n),
        row('Best 5% of trades, share of total R', m.best_5pct_trades_share_of_total_r.value === null ?
            `n/a (${m.best_5pct_trades_share_of_total_r.reason})` :
            pct(m.best_5pct_trades_share_of_total_r.value), m.best_5pct_trades_share_of_total_r.n,
            m.best_5pct_trades_share_of_total_r.top_trades ? `${m.best_5pct_trades_share_of_total_r.top_trades} trades`
                : ''),
        row('Fees (R, a cost)', fmt(m.fees_r.value, 2), m.fees_r.n),
        row('Funding (R, received)', fmt(m.funding_r.value, 2), m.funding_r.n,
            m.funding_r.funding_modelled === false ? 'funding was NOT modelled in this run' : ''),
        row('Smallest edge this sample reliably tells from zero (95%, 80% power)', mde.value === null ?
            `n/a (${mde.reason})` : `${fmt(mde.value)} R`, mde.n, mde.value === null ? '' :
            `an edge of ${fmt(mde.ci_half_width_95)} R (the 95% interval half-width) is missed half the time`),
    ];
}

/** Rows of the risk-based table (docs/backtest-metrics.md, "Risk-based metrics"). */
function riskRows(r) {
    if (r.value === null) {
        return [`| (not computed) | n/a | 0 | ${r.reason} |`];
    }
    const s = r.sharpe;
    const ccy = r.currency;
    const undefOr = (m, text) => (m.value === null ? `n/a (${m.reason})` : text);
    return [
        row('Daily returns', r.sample.daily_returns, r.sample.daily_returns, `${fmt(r.sample.days, 2)} days, ` +
            `equity ${fmt(r.sample.start_equity, 6)} to ${fmt(r.sample.end_equity, 6)} ${ccy}`),
        row('Total return', pct(r.total_return.value, 2), r.total_return.n, `in ${ccy}`),
        row('Annualised return', undefOr(r.annualised_return, pct(r.annualised_return.value, 2)),
            r.annualised_return.n, `compounded, ${YEAR_DAYS_TEXT}`),
        row('Annualised volatility', undefOr(r.annualised_volatility, pct(r.annualised_volatility.value, 2)),
            r.annualised_volatility.n, `daily returns x sqrt(${r.days_per_year || 365})`),
        row('Sharpe ratio', undefOr(s, `${fmt(s.value, 2)} (standard error ${fmt(s.standard_error, 2)})`), s.n,
            'risk-free rate 0; standard error allows for skew and kurtosis, not autocorrelation'),
        row('Max drawdown', pct(r.max_drawdown.value, 2), r.max_drawdown.n, 'daily points'),
        row('Annualised return / max drawdown', undefOr(r.return_over_max_drawdown,
            fmt(r.return_over_max_drawdown.value, 2)), r.return_over_max_drawdown.n),
        row('Turnover (per year, multiple of mean equity)', undefOr(r.turnover, fmt(r.turnover.value, 2)),
            r.turnover.n, 'n = fills'),
        row('Fees', `${fmt(r.fees.value, 6)} ${ccy} (${pct(r.fees.share_of_start_equity, 2)} of start)`, r.fees.n,
            'a cost; n = fills'),
        row('Funding (received)', `${fmt(r.funding.value, 6)} ${ccy} ` +
            `(${pct(r.funding.share_of_start_equity, 2)} of start)`, r.funding.n,
            'negative is paid; n = funding rows'),
        row('Exposure', pct(r.exposure.value), r.exposure.n, 'share of the window with a position; n = fills'),
        row('Average gross leverage', undefOr(r.average_gross_leverage, fmt(r.average_gross_leverage.value, 3)),
            r.average_gross_leverage.n, 'position notional / equity at the daily points'),
    ];
}

const YEAR_DAYS_TEXT = '365 days a year';

/** The carry benchmark's USD section (docs/benchmark-carry.md, "Which currency"). */
function usdLines(u) {
    const head = ['## Risk-based metrics in USD (carry benchmark)', '',
        'The same account valued in USD: BTC equity times the last 1-minute trade close at each daily point. The ' +
        'carry short hedges the BTC collateral, so this is its fair reading; while flat the account is long BTC ' +
        '(docs/benchmark-carry.md, "Which currency").', ''];
    if (u.value === null) {
        return head.concat([`Not computed: ${u.reason}.`, '']);
    }
    const undefOr = (m, text) => (m.value === null ? `n/a (${m.reason})` : text);
    return head.concat(['| Figure | Value | n | Note |', '|---|---|---|---|',
        row('Equity', `${fmt(u.sample.start_equity, 2)} to ${fmt(u.sample.end_equity, 2)} USD`,
            u.sample.daily_returns, 'n = daily returns'),
        row('Total return', pct(u.total_return.value, 2), u.total_return.n, 'in USD'),
        row('Annualised return', undefOr(u.annualised_return, pct(u.annualised_return.value, 2)),
            u.annualised_return.n, `compounded, ${YEAR_DAYS_TEXT}`),
        row('Annualised volatility', undefOr(u.annualised_volatility, pct(u.annualised_volatility.value, 2)),
            u.annualised_volatility.n, 'daily returns x sqrt(365)'),
        row('Sharpe ratio', undefOr(u.sharpe, `${fmt(u.sharpe.value, 2)} (standard error ` +
            `${fmt(u.sharpe.standard_error, 2)})`), u.sharpe.n, 'risk-free rate 0'),
        row('Max drawdown', pct(u.max_drawdown.value, 2), u.max_drawdown.n, 'daily points'),
        row('Funding (received)', `${fmt(u.funding_usd.value, 2)} USD`, u.funding_usd.n, u.funding_usd.note),
        row('Fees', `${fmt(u.fees_usd.value, 2)} USD`, u.fees_usd.n, u.fees_usd.note),
        ...u.by_state.map(x => row(`Days ending ${x.state}`, pct(x.return, 2), x.n, 'compounded USD return')),
        '', '| Year | Daily returns (n) | Return in USD | Annualised volatility | Sharpe | |',
        '|---|---|---|---|---|---|',
        ...riskYearRows(u), '']);
}

function riskYearRows(r) {
    return r.by_year.map(y => `| ${y.year} | ${y.n} | ${pct(y.return, 2)} | ${pct(y.annualised_volatility, 2)} | ` +
        `${fmt(y.sharpe, 2)} | ${y.n < 30 ? 'small sample' : ''} |`);
}

function yearRows(m) {
    return m.by_year.map(y => `| ${y.year} | ${y.n} | ${fmt(y.total_r, 2)} | ${fmt(y.mean_r)} | ` +
        `${pct(y.win_rate)} | ${y.small_sample ? 'small sample' : ''} |`);
}

/** The markdown report. */
function renderReport({manifest, metrics, trades, unfilled, caveats, anomalies, risk}) {
    const c = manifest.config;
    const lines = [];
    const reasons = {};
    for (const t of trades) {
        const k = t.exit_reason || 'no exit';
        reasons[k] = (reasons[k] || 0) + 1;
    }
    lines.push(`# Backtest report: ${manifest.run_id}`, '',
        'Backtest only: no order was placed anywhere. Every figure below states its sample size.', '',
        '## Run', '',
        '| Item | Value |', '|---|---|',
        `| Config sha256 | ${manifest.config_sha256} |`,
        `| Ledger sha256 | ${manifest.ledger_sha256} |`,
        `| Code commit | ${manifest.git && manifest.git.commit ? manifest.git.commit : 'unknown'}` +
        `${manifest.git && manifest.git.dirty ? ' (tracked files modified)' : ''} |`,
        `| Instrument, venue | ${c.instrument}, ${c.venue} |`,
        `| Replay range | ${c.from} to ${c.to} (end excluded) |`,
        `| Data loaded from | ${manifest.data.loaded_from} |`,
        `| Data manifest sha256 | ${manifest.data.manifest_sha256} |`,
        c.timeframes ?
            `| Timeframes (HTF / ITF / LTF) | ${c.timeframes.HTF} / ${c.timeframes.ITF} / ${c.timeframes.LTF} |` :
            `| Strategy | ${c.strategy}: one decision per daily close (docs/benchmark-${c.strategy}.md) |`,
        `| Bars replayed | ${manifest.summary.bars_replayed} |`,
        `| Cost settings | ${JSON.stringify(c.broker)} (unlisted keys use the SimBroker defaults, ` +
        `docs/backtest-simbroker.md) |`,
        c.instrumentSpec ? `| Starting equity | ${c.startingEquity} ${c.instrumentSpec.settlementCurrency} |` :
            `| Starting equity | ${c.startingEquityBTC} BTC |`,
        `| Funding modelled | ${manifest.summary.account.funding_modelled ? 'yes' : 'NO'} |`,
        `| Metrics seed, draws | ${metrics.sample.seed}, ${metrics.sample.bootstrap_reps} |`, '');

    lines.push('## Sample', '',
        `Trades in the log: ${metrics.exclusions.trades_in_log}. ` +
        `In the R metrics: ${metrics.exclusions.trades_in_metrics}. ` +
        `Excluded: ${metrics.exclusions.trades_excluded}. Open at the end of the run: ` +
        `${metrics.exclusions.open_at_end_of_run}. Entries that never filled: ${unfilled.length}.`, '');
    if (metrics.exclusions.trades_excluded > 0) {
        for (const [reason, n] of Object.entries(metrics.exclusions.excluded_by_reason)) {
            lines.push(`- Excluded, ${n}: ${reason}`);
        }
        lines.push('');
    }
    lines.push('Exits: ' + (Object.keys(reasons).sort().map(k => `${k} ${reasons[k]}`).join(', ') || 'none'), '');
    if (metrics.warnings.length) {
        lines.push('### Read this first', '');
        metrics.warnings.forEach(w => lines.push(`- ${w}`));
        lines.push('');
    }

    lines.push('## Metrics', '', '| Figure | Value | n | Note |', '|---|---|---|---|', ...metricRows(metrics), '');
    lines.push('## Results by calendar year (year of exit)', '',
        '| Year | n | Total R | Mean R | Win rate | |', '|---|---|---|---|---|---|', ...yearRows(metrics), '');
    if (risk) {
        lines.push('## Risk-based metrics (no stop needed)', '',
            'Daily equity returns in the settlement currency at the venue\'s daily close, for any strategy, with or ' +
            'without an R multiple (docs/backtest-metrics.md, "Risk-based metrics").', '',
            '| Figure | Value | n | Note |', '|---|---|---|---|', ...riskRows(risk), '');
        if (risk.value !== null) {
            lines.push('| Year | Daily returns (n) | Return | Annualised volatility | Sharpe | |',
                '|---|---|---|---|---|---|', ...riskYearRows(risk), '');
        }
        if (risk.usd_view) {
            lines.push(...usdLines(risk.usd_view));
        }
    }
    if (unfilled.length) {
        lines.push('## Entries that never filled', '', '| Placed | Order | Reason |', '|---|---|---|');
        unfilled.slice(0, 20).forEach(u => lines.push(`| ${u.placed_time} | ${u.order_type} ${u.price} | ` +
            `${u.reason} |`));
        if (unfilled.length > 20) {
            lines.push(`| ... | ${unfilled.length - 20} more | see decisions and requests in the run folder |`);
        }
        lines.push('');
    }
    if (anomalies.length) {
        lines.push('## Ledger anomalies', '');
        anomalies.forEach(a => {
            let detail = '';
            if (a.type === 'entry_rejected') {
                detail = `: ${a.order_type} ${a.price}, refused by the broker: ${a.reason}`;
            } else if (a.type === 'entry_open_at_end') {
                detail = `: ${a.order_type} ${a.price}, rested ${Math.round(a.rested_minutes * 10) / 10} minutes to ` +
                    `the ${a.rest_basis} (${a.note})`;
            } else if (a.type === 'netted_entry') {
                detail = `: ${a.uid} ${a.outcome} ${a.amount} of the open position ${a.open_uid}`;
            }
            lines.push(`- ${a.type} at ${new Date(a.time).toISOString()}${detail}`);
        });
        lines.push('');
    }
    lines.push('## Caveats', '', ...caveats.map(x => `- ${x}`), '');
    return lines.join('\n');
}

/**
 * Write tradelog.csv, metrics.json and report.md into a run folder.
 * @param {string} runDir
 * @param {Object} [options]
 * @param {function(Object): Object} [options.loadHistory]  Bar loader (default: the guarded loader)
 * @param {number} [options.seed]
 * @param {number} [options.bootstrapReps]
 * @returns {{trades: Array, unfilled: Array, metrics: Object, markdown: string, summary: string,
 *     daily: ?{currency: string, returns: Array<{time: number, r: number}>}}}  `daily` holds the daily equity returns
 *     the risk-based metrics use (null when the bars cannot be read), for the trial ledger's weekly return series
 */
function generateReport(runDir, options = {}) {
    const manifest = readJson(path.join(runDir, 'manifest.json'), 'the run manifest');
    if (!manifest.config || !manifest.summary) {
        throw new Error(`${runDir} is not a finished run: the manifest has no config or summary`);
    }
    // Read and hashed element by element: a multi-year ledger is too long for one string (src/backtest/jsonarray.js)
    let ledger;
    try {
        ledger = readJsonArray(path.join(runDir, 'ledger.json'));
    } catch (error) {
        throw new Error(`Cannot read the ledger (ledger.json): ${error.message}`);
    }
    const ledgerHash = hashJsonArray(ledger);
    if (ledgerHash !== manifest.ledger_sha256) {
        throw new Error(`The ledger does not match the manifest: sha256 ${ledgerHash}, manifest ` +
            `${manifest.ledger_sha256}. No report is made from an edited ledger.`);
    }
    const requests = readJson(path.join(runDir, 'requests.json'), 'the order record');
    const caveats = [];
    checkHash('requests.json', requests, manifest.requests_sha256, caveats);
    // Runs from before issue #299 have no rejections.json: null, so the log keeps its old wording
    let rejections = null;
    const rejectionsFile = path.join(runDir, 'rejections.json');
    if (fs.existsSync(rejectionsFile)) {
        rejections = readJson(rejectionsFile, 'the rejection record');
        checkHash('rejections.json', rejections, manifest.rejections_sha256, caveats);
    }
    let decisions = [];
    const decisionsFile = path.join(runDir, 'decisions.json');
    if (fs.existsSync(decisionsFile)) {
        decisions = readJson(decisionsFile, 'the decision record');
        checkHash('decisions.json', decisions, manifest.decisions_sha256, caveats);
    } else {
        caveats.push('This run has no decisions.json (it predates the decision record): zone, timeframe, ' +
            'odds-enhancer, curve and trend columns are empty.');
    }

    const config = manifest.config;
    const spec = resolveSpec(config);
    const window = {from_ms: Date.parse(config.from), to_ms: Date.parse(config.to)};

    let bars = null;
    let mark = null;
    try {
        // A dated-futures run reads the held contract's own bars: marks and excursions are in the broker's prices
        const load = options.loadHistory || (config.cmeFutures ?
            // The series is rebuilt over the run's own load range, so its roll schedule is the run's
            () => futuresRun.rawBars({dataset: config.cmeFutures.dataset, root: config.cmeFutures.root,
                loadFrom: Date.parse(manifest.data.loaded_from), from: window.from_ms, to: window.to_ms}) :
            config.datedFutures ?
                () => datedRun.rawBars({root: config.datedFutures.root, from: window.from_ms, to: window.to_ms}) :
                HistoricalDataConnector.loadHistory);
        const series = config.datedFutures || config.cmeFutures;
        bars = load({manifestPath: series ? undefined : config.data.manifest, from: window.from_ms,
            to: window.to_ms, holdout: {purpose: 'research'}});
        if (!series && fs.existsSync(config.data.manifest) && crypto.createHash('sha256')
            .update(fs.readFileSync(config.data.manifest)).digest('hex') !== manifest.data.manifest_sha256) {
            caveats.push('The data manifest has changed since the run (its sha256 differs from the run manifest).');
        }
        if (bars.length > 0) {
            const last = bars.length - 1;
            // A futures fee is USD per contract: as a rate at the mark it charges exactly that per contract
            mark = {time: bars.time[last] + MINUTE_MS, price: bars.close[last],
                takerFeeRate: config.cmeFutures ? config.cmeFutures.feePerSideUsd /
                    (futuresRun.runSpec(config.cmeFutures.root).contractSize * bars.close[last]) :
                    takerFeeRate(config, spec)};
        } else {
            bars = null;
        }
    } catch (error) {
        bars = null;
        caveats.push(`The 1-minute bars could not be read again (${error.message}): MAE and MFE are empty and a ` +
            `trade open at the end of the run has no exit.`);
    }
    if (!bars && !caveats.some(c => c.startsWith('The 1-minute bars'))) {
        caveats.push('The replay window holds no 1-minute bars: MAE and MFE are empty.');
    }

    const log = buildTradeLog({ledger, requests, rejections, decisions, spec, bars, markToMarket: mark,
        offsetAt: manifest.dated ? datedRun.offsetAtFrom(manifest.dated) :
            manifest.futures ? datedRun.offsetAtFrom(manifest.futures) : null});
    if (config.cmeFutures) {
        // T28a rule 5.7 (P15 `record`): a trade whose entry filled from 08:30 to before 09:30 CT is a first-hour
        // trade. Recorded, decides nothing. GC has no RTH (P14): null
        const rth = hasGapSetups(config.cmeFutures.root);
        for (const t of log.trades) {
            t.first_hour = rth && Number.isFinite(t.entry_ms) ? isFirstHourFill(t.entry_ms) : null;
        }
    }
    const funding = manifest.summary.account.funding_modelled;
    const metrics = computeMetrics(log.trades, {seed: options.seed, bootstrapReps: options.bootstrapReps, window,
        unfilledBrackets: log.unfilled.length, fundingModelled: funding});

    let risk;
    let daily = null;
    if (bars) {
        const venue = HistoricalDataConnector.VENUES[config.venue];
        const offsetMs = ((venue.barOffsetsMinutes && venue.barOffsetsMinutes[1440]) || 0) * MINUTE_MS;
        // A futures run's daily points are its trade-date closes, annualised with sqrt(252) (futuresdaily.js)
        const times = config.cmeFutures ? tradeDatePoints(window.from_ms, window.to_ms,
            closesFromBars(bars.time, window.from_ms, window.to_ms)) : undefined;
        const daysPerYear = config.cmeFutures ? DAYS_PER_YEAR : undefined;
        risk = Object.assign({currency: spec.settlementCurrency},
            computeRiskMetrics({ledger, bars, spec, window, dayOffsetMs: offsetMs, times, daysPerYear}),
            config.cmeFutures ? {days_per_year: DAYS_PER_YEAR} : {});
        daily = {currency: spec.settlementCurrency,
            returns: dailyReturns(equityPoints({ledger, bars, spec, window, dayOffsetMs: offsetMs, times}))};
        if (config.strategy === 'carry') {
            risk.usd_view = usdView({ledger, bars, spec, window, dayOffsetMs: offsetMs});
        }
    } else {
        risk = {value: null, reason: 'the 1-minute bars are not available to mark the position each day'};
    }
    if (config.strategy === 'tsmom') {
        caveats.push('This run is the tsmom benchmark (docs/benchmark-tsmom.md). It places no stop, so it has no R ' +
            'multiple: every trade is excluded from the R metrics. Compare it on the risk-based metrics.');
    }
    if (config.strategy === 'carry') {
        caveats.push('This run is the funding-carry benchmark (docs/benchmark-carry.md). It places no stop, so it ' +
            'has no R multiple: every trade is excluded from the R metrics. Its short hedges the BTC collateral, so ' +
            'the BTC figures above hold a short-BTC exposure while it is short: read it in USD (the USD section).');
    }
    if (config.datedFutures) {
        const d = manifest.dated || {};
        caveats.push('This run trades the continuous series of Deribit dated futures (docs/dated-futures.md). Zones ' +
            'come from the back-adjusted series, whose prices are the held contract\'s plus a whole number of ticks; ' +
            'orders, fills, fees and the figures above are on the held contract\'s own prices. Dated futures have no ' +
            `funding: their cost is the basis, which sits in the prices and in the ${d.rolls_booked || 0} booked ` +
            `roll(s) (${fmt(d.roll_cost_btc, 6)} BTC in fees and slippage). Price-R excursions of a trade that ` +
            'spans a roll mix two contracts\' prices, and a stop moved by the engine after a roll can be named a ' +
            'trail even if it sits at its planned price.');
    } else if (config.cmeFutures) {
        const d = manifest.futures || {};
        caveats.push(`This run trades the continuous series of CME ${config.cmeFutures.root} futures ` +
            '(docs/futures-run.md). Zones come from the back-adjusted series; orders, fills, fees and the figures ' +
            'above are on the held contract\'s own prices, in USD. Fees are ' +
            `${fmt(config.cmeFutures.feePerSideUsd, 2)} USD per contract per side; futures pay no funding. ` +
            `${d.rolls_booked || 0} roll(s) were booked at the next open (${fmt(d.roll_cost_usd, 2)} USD in fees ` +
            'and slippage). Price-R excursions of a trade that spans a roll mix two contracts\' prices, and a stop ' +
            'moved by the engine after a roll can be named a trail even if it sits at its planned price.');
    } else if (funding === false) {
        caveats.push('Funding was not modelled: funding is 0 in every trade. Deribit funding is usually positive, ' +
            'so this flatters long positions (docs/backtest-simbroker.md).');
    }
    if (manifest.git && manifest.git.dirty) {
        caveats.push('The run was made with modified tracked files: the commit does not fully identify the code.');
    }
    if (manifest.data.manifest_gaps > 0) {
        caveats.push(`The data manifest records ${manifest.data.manifest_gaps} gap(s) in the bars.`);
    }
    if (manifest.summary.closes_already_pending > 0) {
        caveats.push(`The engine asked to close an already-closing position ` +
            `${manifest.summary.closes_already_pending} time(s); the connector accepted them without a new order ` +
            `(docs/backtest.md, Known limits).`);
    }
    const carried = manifest.caveats;
    for (const text of Array.isArray(carried) ? carried : (carried ? [carried] : [])) {
        caveats.push(String(text));
    }
    if (log.trades.some(t => t.open_at_end)) {
        caveats.push('A trade open at the end of the run is marked at the last replayed close, with a pretend taker ' +
            'exit fee, and counted with exit reason end_of_run.');
    }
    caveats.push('Times are 1-minute bar open times: a fill is dated to the bar it happened in.',
        'USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable ' +
        'quote); the exchange index price is not used.',
        'Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no ' +
        'partial fill and no queue model (docs/backtest-simbroker.md, Known biases).',
        'A backtest of the current engine also measures its known defects (docs/testing.md).');

    const markdown = renderReport({manifest, metrics, trades: log.trades, unfilled: log.unfilled, caveats,
        anomalies: log.anomalies, risk});
    fs.writeFileSync(path.join(runDir, 'tradelog.csv'), toCsv(log.trades,
        config.cmeFutures ? CSV_COLUMNS.concat(['first_hour']) : CSV_COLUMNS));
    fs.writeFileSync(path.join(runDir, 'metrics.json'), JSON.stringify(Object.assign({}, metrics, {
        run_id: manifest.run_id, config_sha256: manifest.config_sha256, ledger_sha256: manifest.ledger_sha256,
        unfilled_brackets: log.unfilled, anomalies: log.anomalies, caveats: caveats, risk_based: risk,
    }), null, 2) + '\n');
    fs.writeFileSync(path.join(runDir, 'report.md'), markdown + '\n');

    const e = metrics.expectancy_r;
    const summary = metrics.sample.trades === 0 ?
        `[report] ${manifest.run_id}: no trades with an R multiple (${log.trades.length} in the log)` :
        `[report] ${manifest.run_id}: ${metrics.sample.trades} trades, expectancy ${fmt(e.value)} R ` +
        `(n = ${e.n}; 95% bootstrap ${e.bootstrap_ci95 ? `${fmt(e.bootstrap_ci95[0])} to ${fmt(e.bootstrap_ci95[1])}` :
            'n/a'}), win rate ${pct(metrics.win_rate.value)}, max drawdown ${fmt(metrics.max_drawdown_r.value, 2)} R` +
        `${metrics.warnings.length ? `\n[report] ${metrics.warnings.length} warning(s): see report.md` : ''}`;
    const riskSummary = risk.value === null ? '' :
        `\n[report] risk-based: ${risk.sample.daily_returns} daily returns, ` +
        `annualised return ${pct(risk.annualised_return.value, 2)}, Sharpe ${fmt(risk.sharpe.value, 2)}, ` +
        `max drawdown ${pct(risk.max_drawdown.value, 2)}`;
    return {trades: log.trades, unfilled: log.unfilled, metrics, risk, daily, markdown, summary: summary + riskSummary};
}

module.exports = {generateReport, resolveSpec, takerFeeRate, renderReport, readJson};
