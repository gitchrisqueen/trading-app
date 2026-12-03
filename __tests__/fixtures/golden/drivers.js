/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Drivers for the golden fixtures (issue #87, docs/eval-code.md). A driver feeds one fixture to the REAL
// engine (TradingLogic and ChartHelper on the in-memory fake connector) and returns what the engine
// did, in the spec's terms, so it can be compared with the fixture's expected result.
//
// This file is the only place the golden suite touches engine internals. When a task renames or
// moves an engine function, fix it here. When a task adds a spec parameter to the engine, move that
// parameter from ENGINE_FIXED to SETTERS (or add a setter) so fixtures that use it can pass.

const TradingLogic = require('../../../src/tradinglogic');
const ChartHelper = require('../../../src/charthelper');
const zonesModule = require('../../../src/engine/zones');
const candlesModule = require('../../../src/engine/candles');
const FakeDataConnector = require('../../../__mocks__/fakeDataConnector');
const {T0, MINUTE, series} = require('./bars');
const {toBarMap} = require('../candles');

const ch = new ChartHelper();
const INSTRUMENT = 'BTC-PERPETUAL';
// Minutes per timeframe role. HTF / ITF = 3, so the engine's pivot size is 2 bars on each side.
const DEFAULT_TIMEFRAMES = {HTF: 15, ITF: 5, LTF: 1};

// Spec parameters (wiki/TradingStrategyDoc_text_only.md section 13) the engine can be told today.
const SETTERS = {
    min_score: (tl, v) => { tl.minOddsEnhancerScore = v; },
    // Minimum-score mode (T21): 'threshold' or 'seiden'
    score_mode: (tl, v) => { tl.params.scoreMode = v; },
    min_reward_risk: (tl, v) => { tl.minRewardRiskRatio = v; },
    tick_size: (tl, v) => { tl.minTickSize = v; },
    size_step: (tl, v) => { tl.contractMultiple = v; },
    // Zone detection (T19)
    allowContinuation: (tl, v) => { tl.params.allowContinuation = v; },
    distal_span: (tl, v) => { tl.params.distalSpan = v; },
    // Set after construction, as a backtest could: the live start-up refuses 'legacy' (T19)
    zone_detection: (tl, v) => { tl.params.zoneDetection = v; },
    atr_period: (tl, v) => { tl.params.atrPeriod = v; },
    risk_pct: (tl, v) => { tl.params.riskPct = v; },
    // T23: entries and exits. The spec's `opposing_zone` plan is the engine's `zone_target`
    exit_plan: (tl, v) => { tl.params.exitPlan = v === 'opposing_zone' ? 'zone_target' : v; },
    trail_mode: (tl, v) => { tl.params.trailMode = v; },
    entry_mode: (tl, v) => { tl.params.entryMode = v; },
    stop_buffer_ticks: (tl, v) => { tl.params.stopBufferTicks = v; },
    stop_buffer_atr: (tl, v) => { tl.params.stopBufferAtr = v; },
    // Applied together with tick_size after the loop: tick_value = tick_size x multiplier
    multiplier: () => {}
};

// Spec parameters the engine cannot be told, with the one value its fixed behaviour matches today.
// A fixture that sets one of these to another value cannot pass, so it is reported as unsupported.
const ENGINE_FIXED = {
    // The spec parameters the engine can be told are all in SETTERS now (T23, T21)
};

const CURVE_ENGINE = {high: 'HIGH', equilibrium: 'EQUAL', low: 'LOW', unknown: 'UNKOWN'};
const CURVE_SPEC = {High: 'High', Equal: 'Equilibrium', Low: 'Low', Unknown: 'Unknown'};
const TREND_ENGINE = {up: 'UP', sideways: 'SIDEWAYS', down: 'DOWN', unknown: 'UNKOWN'};
const TREND_SPEC = {
    'Uptrend': 'Up', 'Strong Uptrend': 'Up', 'Downtrend': 'Down', 'Strong Downtrend': 'Down',
    'Sideways': 'Sideways', 'UNKOWN': 'Unknown'
};

function timeframesOf(fx) {
    return Object.assign({}, DEFAULT_TIMEFRAMES, fx.timeframes);
}

/** A fixed "now" one hour after the last bar of the fixture, so every bar counts as closed. */
function fixtureNow(fx) {
    const tf = timeframesOf(fx);
    let last = T0;
    for (const [role, rows] of Object.entries(fx.bars || {})) {
        last = Math.max(last, T0 + (rows.length - 1) * tf[role] * MINUTE);
    }
    return last + 60 * MINUTE;
}

/** Apply the fixture's parameters. Returns the ones the engine cannot honour, as "name=value". */
function applyParams(tl, params) {
    const unsupported = [];
    for (const [name, value] of Object.entries(params || {})) {
        if (SETTERS[name]) {
            SETTERS[name](tl, value);
        } else if (!(name in ENGINE_FIXED && ENGINE_FIXED[name] === value)) {
            unsupported.push(`${name}=${value}`);
        }
    }
    if (params && params.multiplier !== undefined) {
        tl.tickValue = tl.minTickSize * params.multiplier;
    }
    return unsupported;
}

function buildEngine(fx) {
    const tf = timeframesOf(fx);
    const connector = new FakeDataConnector(fx.connector || {});
    const tl = new TradingLogic(connector, false);
    tl.HTF = tf.HTF;
    tl.ITF = tf.ITF;
    tl.LTF = tf.LTF;
    tl.insturmentTimeframeMap = new Map([[tf.HTF, INSTRUMENT], [tf.ITF, INSTRUMENT], [tf.LTF, INSTRUMENT]]);
    for (const [role, rows] of Object.entries(fx.bars || {})) {
        tl.barMap.set(tf[role], toBarMap(series(tf[role], rows)));
    }
    if (fx.price !== undefined) {
        connector.setPrice(INSTRUMENT, fx.price);
    }
    const unsupported = applyParams(tl, fx.params);
    return {tl, connector, tf, unsupported};
}

/** The bars of a zone: rows first..last (inclusive) of the LTF series, as engine bars. */
function zoneBars(fx, tf) {
    const [first, last] = fx.base;
    return series(tf.LTF, fx.bars.LTF).slice(first, last + 1);
}

/**
 * The entry zone for fx.base as the engine holds it after assessTimeFrame(LTF): the zone the engine detected with
 * that first base bar (it carries its fixed type and lines, T19), or the plain base bars when the engine holds no
 * such zone (the legacy reading).
 */
function engineZone(tl, fx, tf) {
    const bars = zoneBars(fx, tf);
    const map = tl.baseMap.get(tf.LTF);
    const zone = map && map.get(bars[0].time);
    return zone && zone.length === bars.length ? zone : bars;
}

const barIndex = (time, tfMinutes) => (time - T0) / (tfMinutes * MINUTE);

function bracketMap(b, currentStop, withEntry) {
    const uid = `S:${b.stop}|E:${b.entry}|T:${b.target}|1700000000|1700000100`;
    const exitSide = b.direction === 'buy' ? 'sell' : 'buy';
    const legs = new Map();
    if (withEntry) {
        legs.set('entry', {label: uid + '|entry', direction: b.direction});
    } else {
        legs.set('stop', {label: uid + '|stop', direction: exitSide, stop_price: currentStop,
            order_id: 's1', amount: 400});
        legs.set('target', {label: uid + '|target', direction: exitSide, price: b.target,
            order_id: 't1', amount: 400});
    }
    return new Map([[uid, legs]]);
}

const KINDS = {
    // fx.bar = [open, high, low, close]
    candle(e, fx) {
        const [open, high, low, close] = fx.bar;
        const bar = {time: T0, open, high, low, close};
        return {
            class: ch.isBoringBar(bar) ? 'boring' : (ch.isExcitingBar(bar) ? 'exciting' : 'neither'),
            body: ch.getBarBody(bar),
            range: ch.getBarRange(bar)
        };
    },

    // The zones the engine maps on the LTF: type, first and last base bar, lines and freshness
    zones({tl, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        const map = tl.zoneMap.get(tf.LTF);
        const zones = [];
        for (const type of ['supply', 'demand']) {
            for (const [time, base] of map[type]) {
                const props = ch.getZoneProperties(base, fx.price);
                zones.push({
                    type, firstBar: barIndex(time, tf.LTF), lastBar: barIndex(base[base.length - 1].time, tf.LTF),
                    proximal: props.proximal, distal: props.distal, fresh: map['fresh' + type].has(time)
                });
            }
        }
        return {zones: zones.sort((a, b) => a.firstBar - b.firstBar)};
    },

    // The lines the engine draws for the zone whose base is fx.base = [first, last]. The zone comes from the
    // engine's own detection (zones.findSpecZones), which fixes its type and lines.
    lines({tl, tf}, fx) {
        const found = zonesModule.findSpecZones(series(tf.LTF, fx.bars.LTF), tl.params);
        const zone = found.get(zoneBars(fx, tf)[0].time);
        if (!zone || zone.length !== fx.base[1] - fx.base[0] + 1) {
            return {type: 'none'};
        }
        const props = ch.getZoneProperties(zone, fx.price);
        return {type: props.isSupply ? 'supply' : (props.isDemand ? 'demand' : 'none'),
            proximal: props.proximal, distal: props.distal};
    },

    // Average True Range of the LTF bars, ending at the last bar
    atr({tl, tf}, fx) {
        return {atr: candlesModule.getAtr(series(tf.LTF, fx.bars.LTF), tl.params.atrPeriod,
            tl.params.atrSmoothing)};
    },

    legOut({tl, tf}, fx) {
        const legs = tl.getLegsOut(zoneBars(fx, tf), tf.LTF);
        return {legOutCount: legs ? legs.length : 0};
    },

    // The zone is the one the engine detected (it carries its lines and where its leg-out ends, T20)
    freshness({tl, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        const base = engineZone(tl, fx, tf);
        return {fresh: tl.isFreshZone(base, tf.LTF), freshnessScore: tl.getOddEnhancers(base, tf.LTF).freshness};
    },

    // Zone-level enhancers for the base fx.base
    // The zone is the one the engine detected, which carries the strength and time measured when it was found (T21)
    enhancer({tl, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        return tl.getOddEnhancers(engineZone(tl, fx, tf), tf.LTF);
    },

    // Enhancers carried by the trade the engine builds from the entry zone fx.base
    tradeEnhancer({tl, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        const order = tl.getTradeOrder(engineZone(tl, fx, tf), tf.LTF);
        return order ? Object.assign({}, order.bracketOrder.oddsEnhancer) : {};
    },

    scoreTotal({tl}, fx) {
        return {total: tl.getBracketOrderOddsEnhancerScore({oddsEnhancer: fx.enhancers})};
    },

    curve({tl, tf}) {
        tl.assessTimeFrame(tf.HTF);
        tl.determineCurve();
        return {curve: CURVE_SPEC[tl.getCurve()]};
    },

    trend({tl}) {
        tl.determineTrend();
        return {trend: TREND_SPEC[tl.getTrend()]};
    },

    // determineTrades with the curve and trend given, and the enhancer scores fixed by the fixture
    // so that only the rule under test decides. fx.zone ('supply' | 'demand') asks for one action.
    queue({tl, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        if (fx.bars.ITF) {
            tl.assessTimeFrame(tf.ITF);
        }
        tl.curve = tl.curvePlacements[CURVE_ENGINE[fx.curve]];
        tl.trend = tl.trends[TREND_ENGINE[fx.trend]];
        if (fx.enhancers) {
            tl.getOddEnhancers = () => Object.assign({}, fx.enhancers);
        }
        tl.determineTrades();
        const queued = [...tl.getQueuedOrders().values()].map((o) => o.direction).sort();
        // The entry mode is read from the order type: a confirmation entry is a market order (T23), a limit entry
        // rests at the proximal line
        const orders = [...tl.getQueuedOrders().values()];
        const entry = orders.length ? (/_market$/.test(orders[0].entry.orderType) ? 'confirmation' : 'limit') : 'skip';
        const result = {queued, entry};
        if (fx.zone === 'supply') {
            result.action = queued.includes('sell') ? 'Sell' : 'Wait';
        } else if (fx.zone === 'demand') {
            result.action = queued.includes('buy') ? 'Buy' : 'Wait';
        }
        return result;
    },

    // The bracket the engine builds from the entry zone fx.base
    trade({tl, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        const order = tl.getTradeOrder(engineZone(tl, fx, tf), tf.LTF);
        if (!order) {
            return {order: false};
        }
        const bo = order.bracketOrder;
        return {
            direction: bo.direction, entry: bo.entry.price, stop: bo.stop.price, target: bo.target.price,
            entryOrder: bo.entry.orderType, stopOrder: bo.stop.orderType, targetOrder: bo.target.orderType
        };
    },

    // A bracket with the given prices: risk, reward and reward-to-risk as the engine computes them
    bracket({tl}, fx) {
        const blank = tl.getBracketOrderBlank();
        const b = fx.bracket;
        const bo = tl.createCompleteBracketOrder(b.direction === 'buy' ? blank.BUY : blank.SELL,
            b.stop, b.entry, b.target, {});
        return {risk: tl.getBORisk(bo), reward: tl.getBOReward(bo), rr: tl.getBORRratio(bo)};
    },

    // Stop management: the stop price after one pass of the engine's trail logic at fx.price
    async manage({tl, connector}, fx) {
        const start = fx.currentStop !== undefined ? fx.currentStop : fx.bracket.stop;
        await tl.updateTrailStops(bracketMap(fx.bracket, start, false));
        const edits = connector.callsTo('editStopOrder');
        return {stop: edits.length ? edits[edits.length - 1].args[2] : start};
    },

    // An unfilled entry with price at fx.price: is it cancelled as a missed entry?
    async missed({tl, connector}, fx) {
        await tl.handleMissedEntries(bracketMap(fx.bracket, fx.bracket.stop, true));
        return {cancelled: connector.callsTo('cancelByLabel').length > 0};
    },

    // A queued limit entry (fx.bracket) with price at fx.price: what one placement pass sends for it ('limit',
    // 'stop_market', 'market' or 'none') and whether it is still queued afterwards
    async place({tl, connector}, fx) {
        const b = fx.bracket;
        const blank = tl.getBracketOrderBlank();
        const uid = `S:${b.stop}|E:${b.entry}|T:${b.target}|1700000000|1700000100`;
        tl.ordersQueue.set(uid, tl.createCompleteBracketOrder(b.direction === 'buy' ? blank.BUY : blank.SELL,
            b.stop, b.entry, b.target, {}));
        await tl.placeQueuedBracketOrders();
        const sent = connector.callsTo('placeOrder').map((c) => c.args[1].replace(/^(buy|sell)_/, ''));
        return {sent: sent.length ? sent[0] : 'none', queued: tl.getQueuedOrders().has(uid)};
    },

    // One zone pair over several LTF bars (issue #193). fx.steps run in order: `{bars: [rows]}` adds LTF bars after
    // the fixture's (and re-assesses the LTF), `{price}` moves the price, `'decide'` runs determineTrades with the
    // curve and trend given and the strength, time and profit-zone scores fixed by fx.enhancers (the freshness is
    // the engine's own), `'place'` runs one placement pass, `'finish'` ends the active bracket as a fill and a target
    // would (the engine's own finish and release). Returns the entry labels sent, as `first`, `repeat` (the same
    // uid with a repeat marker) or `other`, how many brackets are queued at the end, and the zone-pair counts.
    async zonePair({tl, connector, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        tl.curve = tl.curvePlacements[CURVE_ENGINE[fx.curve]];
        tl.trend = tl.trends[TREND_ENGINE[fx.trend]];
        const own = tl.getOddEnhancers.bind(tl);
        tl.getOddEnhancers = (...args) => Object.assign(own(...args), fx.enhancers);
        const added = [];
        const sent = [];
        const tm = tl.tradeManager;
        const placeAndRecord = async () => {
            const before = connector.callsTo('placeOrder').length;
            await tl.placeQueuedBracketOrders();
            for (const call of connector.callsTo('placeOrder').slice(before)) {
                sent.push(call.args[4]);
            }
        };
        for (const step of fx.steps) {
            if (step === 'decide') {
                tl.determineTrades();
            } else if (step === 'place') {
                await placeAndRecord();
            } else if (step === 'finish') {
                const uid = tl.activeBracket.uid;
                tm.markBracketFinished(uid);
                tm.releaseBracket(uid);
            } else if (step.bars) {
                const all = series(tf.LTF, fx.bars.LTF.concat(added, step.bars));
                for (const bar of all.slice(fx.bars.LTF.length + added.length)) {
                    tl.addBarToMap(tf.LTF, bar);
                }
                added.push(...step.bars);
                tl.assessTimeFrame(tf.LTF);
            } else if (step.price !== undefined) {
                connector.setPrice(INSTRUMENT, step.price);
            }
        }
        const first = sent.length ? sent[0].replace(/\|entry$/, '') : null;
        const kind = (label) => {
            const uid = label.replace(/\|entry$/, '');
            return uid === first ? 'first' : (uid.startsWith(first + '|r') ? 'repeat' : 'other');
        };
        const counts = tl.getZonePairCounts();
        return {entries: sent.filter((label) => label.endsWith('|entry')).map(kind),
            queued: tl.getQueuedOrders().size, replaced: counts.queuedReplaced,
            staleDropped: counts.staleQueuedDropped + counts.staleEntriesCancelled};
    },

    // Position size in contracts or USD (fx.form 'tick' or 'inverse'), as the engine sizes a bracket (T18).
    // The fixtures test the risk rule alone: costs are off and the leverage check is out of the way (it has its
    // own tests), so the size is exactly floor(risk amount / loss at the stop).
    size({tl}, fx) {
        const p = fx.params;
        tl.instrumentSpec = fx.form === 'tick' ?
            {inverse: false, tickSize: p.tick_size, tickValue: p.tick_size * p.multiplier, sizeStep: p.size_step,
                minSize: p.size_step, takerFee: 0, settlementCurrency: 'BTC'} :
            {inverse: true, tickSize: 0.5, contractSize: p.size_step, takerFee: 0, settlementCurrency: 'BTC'};
        tl.params.includeCostsInRisk = false;
        tl.params.maxLeverage = 1000;
        const blank = tl.getBracketOrderBlank();
        const long = fx.stop < fx.entry;
        const target = fx.entry + (fx.entry - fx.stop) * 3;
        const bo = tl.createCompleteBracketOrder(long ? blank.BUY : blank.SELL, fx.stop, fx.entry, target, {});
        return {size: tl.getBracketTradeSize(bo).size};
    },

    // The entry the engine builds for the zone fx.base in confirmation mode: the order type ('market' or 'limit')
    // and the entry price; {} when no bracket is built
    confirmation({tl, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        const order = tl.getTradeOrder(zoneBars(fx, tf), tf.LTF);
        if (!order) {
            return {};
        }
        const type = order.bracketOrder.entry.orderType;
        return {orderType: /_market$/.test(type) ? 'market' : (/_limit$/.test(type) ? 'limit' : type),
            entry: order.bracketOrder.entry.price};
    },

    // Technical trail: the stop after one pass of the engine's stop management at fx.price, with the LTF zones
    // of fx.bars assessed first
    async trail({tl, connector, tf}, fx) {
        tl.assessTimeFrame(tf.LTF);
        const start = fx.currentStop !== undefined ? fx.currentStop : fx.bracket.stop;
        const map = bracketMap(fx.bracket, start, false);
        // The entry filled at fx.filledBar (an LTF row index): the trail counts only violations after the fill
        if (fx.filledBar !== undefined) {
            tl.tradeManager._filledAt.set([...map.keys()][0], T0 + fx.filledBar * tf.LTF * MINUTE);
        }
        await tl.updateTrailStops(map);
        const edits = connector.callsTo('editStopOrder');
        return {stop: edits.length ? edits[edits.length - 1].args[2] : start};
    }
};

/**
 * Run one fixture through the engine.
 * @returns {Promise<{result: Object, unsupported: string[]}>} what the engine did, and the fixture
 *   parameters it cannot honour. A throw inside the engine is returned as {threw: message}.
 */
async function run(fx) {
    const engine = buildEngine(fx);
    let result;
    try {
        result = await KINDS[fx.kind](engine, fx);
    } catch (err) {
        result = {threw: err.message};
    }
    return {result, unsupported: engine.unsupported};
}

module.exports = {run, fixtureNow, KINDS, DEFAULT_TIMEFRAMES, SETTERS, ENGINE_FIXED};
