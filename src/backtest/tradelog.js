/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The trade log: one row per round trip, built from a backtest run's broker ledger and order record.
 * Definitions are in docs/backtest-metrics.md. Backtest reporting only: nothing here places an order.
 *
 * A trade is one round trip of the position, flat to flat, found from the ledger's own `position` field. It is
 * linked to its bracket (the engine's `<uid>|entry`, `|stop`, `|target` orders, docs/architecture.md) through the
 * label of its first entry fill. Brackets whose entry never filled are returned separately.
 *
 * R multiple = net P&L / planned initial risk, both in the settlement currency:
 *   net P&L      = realised P&L - fees + funding, over the whole round trip
 *   planned risk = entry amount x the distance from the PLANNED entry price to the PLANNED stop price
 *                  (inverse: amount * |1/entry - 1/stop|; linear: amount * |entry - stop|)
 * Slippage, fees and funding are measured in the numerator against a risk fixed by the plan: adverse ones lower R,
 * favourable ones (a gap through the target, a better fill) can raise it. A zero, missing or
 * non-finite planned risk gives `r_multiple: null` and a reason, never 0.
 */

const {csvCell} = require('./csvcell');

const MINUTE_MS = 60000;
const EPS = 1e-9;
const UID_PATTERN = /^S:([^|]+)\|E:([^|]+)\|T:([^|]+)\|/;
const STABLE_QUOTES = new Set(['USD', 'USDC', 'USDT']);
// The roles of the two fills that book a roll of a dated future (datedrun.js ROLL_CLOSE and ROLL_OPEN)
const ROLL_ROLES = ['rollclose', 'rollopen'];

/** `<uid>|<role>` to `{uid, role}`. The uid itself holds `|`, so the role is the last part. */
function splitLabel(label) {
    const parts = String(label).split('|');
    const role = parts.pop();
    return {uid: parts.join('|'), role: role};
}

/** Planned prices from a bracket uid `S:<stop>|E:<entry>|T:<target>|...`, or nulls. */
function parseUid(uid) {
    const m = UID_PATTERN.exec(String(uid));
    const num = (x) => (m && Number.isFinite(Number(x)) ? Number(x) : null);
    return {stop: m ? num(m[1]) : null, entry: m ? num(m[2]) : null, target: m ? num(m[3]) : null};
}

/**
 * A bracket's planned prices in the held contract's own prices. The engine of a dated-futures run plans in the
 * adjusted series and writes those prices into the bracket uid; the orders and the ledger are in raw prices, so a
 * planned price is `price - offset`, the offset in force when the bracket was ordered.
 */
function shiftPlanned(planned, offset) {
    const shift = (x) => (x === null ? null : x - offset);
    return {stop: shift(planned.stop), entry: shift(planned.entry), target: shift(planned.target)};
}

/** Two prices equal up to float noise (a price plus a whole number of 0.10 ticks need not be exact). */
function nearlyEqual(a, b) {
    return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

/** Average price of fills `[{price, amount}]`: harmonic for an inverse contract, arithmetic for a linear one. */
function averagePrice(fills, inverse) {
    let amount = 0;
    let weighted = 0;
    for (const f of fills) {
        amount += f.amount;
        weighted += inverse ? f.amount / f.price : f.amount * f.price;
    }
    return inverse ? amount / weighted : weighted / amount;
}

/** P&L of a signed size from `entry` to `exit` in the settlement currency (the broker's formula). */
function pnl(spec, size, entry, exit) {
    return spec.inverse ? size * (1 / entry - 1 / exit) : size * (exit - entry);
}

/** Settlement currency units to USD at a price, or null when the conversion is not known. */
function usdPerUnit(spec, price) {
    if (spec.inverse) {
        return price;                     // settles in the base currency, the instrument price is USD per unit
    }
    return STABLE_QUOTES.has(spec.settlementCurrency) ? 1 : null;
}

function iso(ms) {
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** First index in sorted `times` whose value is >= t. */
function lowerBound(times, t) {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] < t) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * Worst and best excursion of a trade in price-R, from the 1-minute bars while it was open.
 *   MAE: the lowest low (long) or highest high (short) over the bars from the entry bar to the exit bar inclusive.
 *        The extreme may have come before the entry fill inside the entry bar, so MAE is overstated in price,
 *        never understated.
 *   MFE: the best price over the bars strictly between the entry bar and the exit bar. The ordering inside the entry
 *        and exit bars is unknown, so those two bars do not count; the entry and exit prices themselves do.
 *        MFE is understated in price, never overstated.
 * Both are price distances divided by the planned risk in PRICE, signed so MAE <= 0 <= MFE. For an inverse contract
 * a price-R is not the same as the r_multiple (P&L in BTC is not linear in price), so the two are not comparable.
 */
function excursions(bars, long, entryMs, exitMs, entryPrice, exitPrice, riskPrice, shiftAt) {
    if (!bars) {
        return {mae_r: null, mfe_r: null, excursion_reason: 'no 1-minute bars were loaded'};
    }
    if (!(riskPrice > 0)) {
        return {mae_r: null, mfe_r: null, excursion_reason: 'no planned risk in price'};
    }
    const first = lowerBound(bars.time, entryMs);
    const last = lowerBound(bars.time, exitMs + 1) - 1;
    if (first > last) {
        return {mae_r: null, mfe_r: null, excursion_reason: 'no 1-minute bar between entry and exit'};
    }
    const sign = long ? 1 : -1;
    // A dated or futures series (issue #469): every price in one space, the contract's raw price plus the offset of
    // the contract held at its time, so a trade that spans a roll never mixes two contracts' levels
    const shift = shiftAt || (() => 0);
    const entry = entryPrice + shift(entryMs);
    const exit = exitPrice + shift(exitMs);
    let worst = Math.min(0, sign * (exit - entry));
    let best = Math.max(0, sign * (exit - entry));
    for (let i = first; i <= last; i++) {
        const off = shift(bars.time[i]);
        const adverse = sign * ((long ? bars.low[i] : bars.high[i]) + off - entry);
        worst = Math.min(worst, adverse);
        if (bars.time[i] > entryMs && bars.time[i] < exitMs) {
            best = Math.max(best, sign * ((long ? bars.high[i] : bars.low[i]) + off - entry));
        }
    }
    return {mae_r: worst / riskPrice, mfe_r: best / riskPrice, excursion_reason: null};
}

/**
 * Exit reason of a closed trade from its last exit fill and the stop edits the engine sent. A trade with a partial
 * exit (V08b) has two or more exit fills; it is named by the last one, like every trade.
 */
function exitReason(lastExit, entryPlanned, edits, stopPlanned, same = (a, b) => a === b) {
    const role = splitLabel(lastExit.label).role;
    if (lastExit.label === 'close_position') {
        return 'market_flatten';
    }
    if (role === 'target') {
        return 'target';
    }
    if (role === 'tstop') {
        // The engine's time stop (variant V08a): a reduce_only market close labelled `<uid>|tstop`
        return 'time_stop';
    }
    if (role === 'ptgt') {
        // The engine's partial target leg (variant V08b), when it is the last exit: a reduce_only limit `<uid>|ptgt`
        return 'partial_target';
    }
    if (role === 'stop') {
        // An edit that left the stop at its planned price only cut its size (after a partial exit, V08b): not a move
        const moved = edits.filter(e => e.orderId === lastExit.order_id && e.time <= lastExit.time &&
            !same(e.stopPrice, stopPlanned));
        if (moved.length === 0) {
            return 'stop';
        }
        // An edit that put the stop exactly at the planned entry price is a breakeven stop; any other move is a trail
        return same(moved[moved.length - 1].stopPrice, entryPlanned) ? 'breakeven_stop' : 'trail_stop';
    }
    return 'other';
}

/** Entry requests (`placeOrder` of a non-reduce-only `<uid>|entry`), the edits, and the cancels, from requests.json. */
function readRequests(requests) {
    const entries = [];
    const edits = [];
    const cancels = [];
    requests.forEach((r, seq) => {
        if (r.method === 'placeOrder') {
            const [, orderType, amount, price, label, reduceOnly] = r.args;
            const {uid, role} = splitLabel(label);
            if (role === 'entry' && !reduceOnly) {
                entries.push({seq: seq, time: r.time, uid: uid, label: label, orderType: orderType, amount: amount,
                    price: price, offset: r.offset});
            }
        } else if (r.method === 'editStopOrder') {
            edits.push({time: r.time, orderId: r.args[0], stopPrice: Number(r.args[2]), offset: r.offset});
        } else if (r.method === 'cancelByLabel') {
            cancels.push({time: r.time, label: r.args[0]});
        }
    });
    // Each request owns the window [its time, the next request with the same label)
    const byLabel = new Map();
    for (const e of entries) {
        if (!byLabel.has(e.label)) {
            byLabel.set(e.label, []);
        }
        byLabel.get(e.label).push(e);
    }
    for (const list of byLabel.values()) {
        list.forEach((e, i) => {
            e.windowEnd = i + 1 < list.length ? list[i + 1].time : Infinity;
        });
    }
    return {entries, edits, cancels, byLabel};
}

/** The entry request whose window holds an entry fill with this label and time, or null. */
function matchRequest(read, label, time) {
    const list = read.byLabel.get(label) || [];
    for (const e of list) {
        if (time >= e.time && time < e.windowEnd) {
            return e;
        }
    }
    return null;
}

/**
 * Cut the ledger into round trips. Funding rows are attached to the trade open when they were booked.
 * @returns {{trips: Array, anomalies: Array}}
 */
function segment(ledger) {
    const trips = [];
    const anomalies = [];
    let open = null;
    let position = 0;
    const start = (fill, amount, fee) => ({
        entries: [{fill: fill, amount: amount, fee: fee}], exits: [], funding: [], realised: 0, fees: fee,
        long: fill.direction === 'buy',
    });
    for (const e of ledger) {
        if (e.type === 'funding') {
            if (open) {
                open.funding.push(e);
            } else {
                anomalies.push({type: 'funding_without_position', time: e.time, amount: e.amount});
            }
            continue;
        }
        if (e.type !== 'fill') {
            continue;                         // deposits; fee rows repeat the fee already on the fill
        }
        if (ROLL_ROLES.includes(splitLabel(e.label).role)) {
            // A roll of a dated future (src/backtest/datedrun.js): the same position moves to the next contract.
            // It is neither an exit nor an entry, so the trade goes on; its P&L and fees belong to the trade.
            position = e.position;
            if (open) {
                open.realised += e.realized_pnl;
                open.fees += e.fee;
            } else {
                anomalies.push({type: 'roll_without_position', time: e.time, label: e.label});
            }
            continue;
        }
        const before = position;
        const after = e.position;
        position = after;
        if (Math.abs(before) < EPS) {
            open = start(e, e.amount, e.fee);
            continue;
        }
        if (Math.sign(before) === Math.sign(after) && Math.abs(after) > Math.abs(before)) {
            open.entries.push({fill: e, amount: e.amount, fee: e.fee});     // adds to the position
            open.fees += e.fee;
            continue;
        }
        const flip = Math.abs(after) >= EPS && Math.sign(before) !== Math.sign(after);
        const closing = flip ? Math.abs(before) : e.amount;
        const share = e.amount > 0 ? closing / e.amount : 1;
        const label = splitLabel(e.label);
        if (label.role === 'entry') {
            // The broker nets: another zone's entry filled against this open position (#307). It still counts as an
            // exit here, as before; the anomaly only says that the "exit" was really an entry.
            anomalies.push({type: 'netted_entry', time: e.time, uid: label.uid,
                open_uid: splitLabel(open.entries[0].fill.label).uid, amount: closing,
                outcome: flip ? 'flipped' : (Math.abs(after) < EPS ? 'closed' : 'reduced')});
        }
        open.exits.push({fill: e, amount: closing, fee: e.fee * share});
        open.fees += e.fee * share;
        open.realised += e.realized_pnl;
        if (flip || Math.abs(after) < EPS) {
            open.closed = true;
            if (flip) {
                open.flipped = true;
                anomalies.push({type: 'position_flipped', time: e.time, label: e.label});
            }
            trips.push(open);
            open = null;
            if (flip) {
                open = start(e, e.amount - closing, e.fee * (1 - share));
            }
        }
    }
    if (open) {
        open.closed = false;
        trips.push(open);
    }
    return {trips, anomalies};
}

/**
 * One `entry_open_at_end` anomaly for each entry order that was sent and has neither a fill nor a cancel (issue #215).
 * The rest is measured from the order's placement to the end of the replay (the mark's time), or, with no mark, to the
 * last time in the ledger or the requests, and the anomaly says which. The run files do not record a broker
 * rejection, so the note says that this entry cannot be told from one here. When the run recorded rejections
 * (`rejected` is an array, issue #299) the entries it names are not listed here and the note says none was recorded.
 */
function restingEntryAnomalies(entries, ledger, requests, markToMarket, rejected = null) {
    if (entries.length === 0) {
        return [];
    }
    let end;
    let basis;
    if (markToMarket) {
        end = markToMarket.time;
        basis = 'end of the replay';
    } else {
        end = -Infinity;                  // a loop, not Math.max(...rows): a long run has more rows than a call takes
        for (const r of ledger) {
            end = Math.max(end, r.time);
        }
        for (const r of requests) {
            end = Math.max(end, r.time);
        }
        basis = 'last recorded event';
    }
    return entries.map(e => ({
        type: 'entry_open_at_end',
        time: e.time,
        uid: e.uid,
        order_type: e.orderType,
        amount: e.amount,
        price: e.price,
        placed_time: iso(e.time),
        rested_minutes: Math.max(0, (end - e.time) / MINUTE_MS),
        rest_ends: iso(end),
        rest_basis: basis,
        note: rejected ? 'sent, no fill and no cancel recorded, and no broker rejection was recorded for it' :
            'sent, no fill and no cancel recorded; a broker rejection is not recorded, so the run files cannot ' +
            'rule one out',
    }));
}

/**
 * One `entry_rejected` anomaly for each entry request the broker refused (issue #299). A rejection belongs to one
 * request: the entry with its label placed at the rejection's time. Each rejection is used once.
 * @returns {Map<Object, Object>} entry request -> rejection
 */
function matchRejections(entries, rejections) {
    const free = (rejections || []).slice();
    const matched = new Map();
    for (const e of entries) {
        const i = free.findIndex(r => r.label === e.label && r.time === e.time);
        if (i >= 0) {
            matched.set(e, free.splice(i, 1)[0]);
        }
    }
    return matched;
}

function rejectedEntryAnomaly(e, rejection) {
    return {
        type: 'entry_rejected',
        time: e.time,
        uid: e.uid,
        order_type: e.orderType,
        amount: e.amount,
        price: e.price,
        placed_time: iso(e.time),
        rejected_time: iso(rejection.time),
        reason: rejection.reason,
    };
}

/**
 * Build the trade log.
 * @param {Object} input
 * @param {Array} input.ledger         ledger.json
 * @param {Array} input.requests       requests.json (every order call the engine made)
 * @param {Array} [input.rejections]   rejections.json (every refused placeOrder: {time, uid, label, order_type,
 *        reason}); null for a run that predates the record, whose unfilled entries cannot be told from a refusal
 * @param {Array} [input.decisions]    decisions.json (facts at decision time); missing facts become null
 * @param {Object} input.spec          {inverse: boolean, settlementCurrency: string, name?: string}
 * @param {Object} [input.bars]        1-minute bar columns {time, high, low} covering the run, for MAE and MFE
 * @param {{time: number, price: number, takerFeeRate: number}} [input.markToMarket]
 *        Where a trade still open at the end of the run is marked: the end time, the last close and the taker rate
 *        for a pretend exit fee. Without it such a trade has no exit and no R.
 * @param {function(number): number} [input.offsetAt]  A dated-futures run only: the offset between the engine's
 *        prices (the bracket uid's) and the orders' and ledger's at a time (datedrun.js `offsetAtFrom`)
 * @returns {{trades: Array, unfilled: Array, anomalies: Array}}
 */
function buildTradeLog({ledger, requests, rejections = null, decisions = [], spec, bars = null, markToMarket = null,
    offsetAt = null}) {
    if (!spec || typeof spec.inverse !== 'boolean' || !spec.settlementCurrency) {
        throw new Error('buildTradeLog: spec needs inverse (boolean) and settlementCurrency');
    }
    const read = readRequests(requests);
    const {trips, anomalies} = segment(ledger);
    const matched = new Set();
    const trades = [];

    for (const trip of trips) {
        const firstFill = trip.entries[0].fill;
        const request = matchRequest(read, firstFill.label, firstFill.time);
        if (request) {
            matched.add(request);
        }
        for (const extra of trip.entries.slice(1)) {          // a scale-in belongs to the same bracket
            const r = matchRequest(read, extra.fill.label, extra.fill.time);
            if (r) {
                matched.add(r);
            }
        }
        for (const exit of trip.exits) {                      // an entry fill that only reduced the position (#300)
            if (splitLabel(exit.fill.label).role === 'entry') {
                const r = matchRequest(read, exit.fill.label, exit.fill.time);
                if (r) {
                    matched.add(r);
                }
            }
        }
        const uid = request ? request.uid : null;
        // The offset a request's prices were converted with: recorded on the request since issue #469, else derived
        const offsetOf = (r) => (typeof r.offset === 'number' ? r.offset : offsetAt(r.time));
        // The plan in the prices of the contract the entry FILLED on (issue #469): a resting entry ordered before a
        // roll and filled after it was resized to the new contract, so its risk is read on the new contract. A fill at
        // time t is on the contract held from t on: `offsetAt` (strictly before) gives it at t + 1 ms
        const entryOffset = offsetAt && request ? offsetAt(firstFill.time + 1) : null;
        const planned = entryOffset !== null ? shiftPlanned(parseUid(uid), entryOffset) : parseUid(uid);
        // A stop edit after a roll is in the new contract's prices: compared with the plan in the entry's contract
        // (issue #469), so a stop the engine left at its planned level is not named a trail
        const edits = entryOffset !== null ? read.edits.map((e) => Object.assign({}, e,
            {stopPrice: e.stopPrice + offsetOf(e) - entryOffset})) : read.edits;
        const same = entryOffset !== null ? nearlyEqual : undefined;
        const decision = uid === null ? null : decisions.filter(d => d.uid === uid && d.time <= request.time).pop();
        const entryFills = trip.entries.map(x => ({price: x.fill.price, amount: x.amount}));
        const entryAmount = entryFills.reduce((a, f) => a + f.amount, 0);
        const entryPrice = averagePrice(entryFills, spec.inverse);
        const entryMs = firstFill.time;
        const sign = trip.long ? 1 : -1;

        let exitMs = null;
        let exitPrice = null;
        let reason = null;
        let realised = trip.realised;
        let fees = trip.fees;
        let feesNote = null;
        const openAtEnd = !trip.closed;
        if (trip.closed) {
            const exitFills = trip.exits.map(x => ({price: x.fill.price, amount: x.amount}));
            exitPrice = averagePrice(exitFills, spec.inverse);
            exitMs = trip.exits[trip.exits.length - 1].fill.time;
            reason = trip.flipped ? 'other' : exitReason(trip.exits[trip.exits.length - 1].fill, planned.entry,
                edits, planned.stop, same);
        } else if (markToMarket) {
            const exited = trip.exits.reduce((a, x) => a + x.amount, 0);
            const remaining = entryAmount - exited;
            exitMs = markToMarket.time;
            exitPrice = markToMarket.price;
            reason = 'end_of_run';
            realised += pnl(spec, sign * remaining, entryPrice, exitPrice);
            fees += markToMarket.takerFeeRate * (spec.inverse ? remaining / exitPrice : remaining * exitPrice);
            feesNote = 'includes a pretend taker exit fee at the end-of-run mark';
        }

        const funding = trip.funding.reduce((a, f) => a + f.amount, 0);
        const complete = exitMs !== null;
        const net = complete ? realised - fees + funding : null;

        let riskReason = null;
        let riskPrice = null;
        let riskCcy = null;
        if (planned.stop === null || planned.entry === null) {
            riskReason = uid === null ? 'entry fill matches no recorded bracket' : 'planned stop or entry unreadable';
        } else {
            riskPrice = Math.abs(planned.entry - planned.stop);
            riskCcy = spec.inverse ? entryAmount * Math.abs(1 / planned.entry - 1 / planned.stop) :
                entryAmount * riskPrice;
            if (!(riskCcy > 0) || !Number.isFinite(riskCcy)) {
                riskReason = 'planned risk is zero or not finite';
                riskPrice = null;
                riskCcy = null;
            }
        }
        let nullReason = riskReason;
        if (!complete) {
            nullReason = 'open at the end of the run and no mark price was given';
        }
        const r = (nullReason === null) ? net / riskCcy : null;
        const usd = complete ? usdPerUnit(spec, exitPrice) : null;
        // A bar or a fill at time t is on the contract held from t on: the offset of every roll effective at or
        // before t, which `offsetAt` (strictly before) gives at t + 1 ms
        const shiftAt = offsetAt ? (t) => offsetAt(t + 1) - offsetAt(entryMs + 1) : null;
        const exc = complete ? excursions(bars, trip.long, entryMs, exitMs, entryPrice, exitPrice, riskPrice, shiftAt) :
            {mae_r: null, mfe_r: null, excursion_reason: 'trade has no exit'};
        const oe = decision && decision.oddsEnhancer ? decision.oddsEnhancer : null;
        const zf = decision && decision.zoneFeatures ? decision.zoneFeatures : null;     // V10, docs/zone-features.md

        trades.push({
            trade_id: trades.length + 1,
            uid: uid,
            instrument: firstFill.instrument || spec.name || null,
            side: trip.long ? 'long' : 'short',
            decision_recorded: !!decision,
            decision_time: decision ? iso(decision.time) : null,
            zone: decision ? decision.zone : null,
            timeframe_role: decision ? decision.role : null,
            timeframe: decision ? decision.timeframe : null,
            curve: decision ? decision.curve : null,
            trend: decision ? decision.trend : null,
            oe_freshness: oe ? oe.freshness : null,
            oe_strength: oe ? oe.strength : null,
            oe_time: oe ? oe.time : null,
            oe_profit_zone: oe ? oe.profitZone : null,
            oe_score: decision ? decision.oddsEnhancerScore : null,
            planned_entry: planned.entry,
            planned_stop: planned.stop,
            planned_target: planned.target,
            risk_price: riskPrice,
            risk_ccy: riskCcy,
            settlement_currency: spec.settlementCurrency,
            entry_time: iso(entryMs),
            entry_ms: entryMs,
            entry_price: entryPrice,
            entry_amount: entryAmount,
            exit_time: iso(exitMs),
            exit_ms: exitMs,
            exit_price: exitPrice,
            exit_reason: reason,
            open_at_end: openAtEnd,
            fees_ccy: fees,
            fees_note: feesNote,
            funding_ccy: funding,
            gross_pnl_ccy: complete ? realised : null,
            net_pnl_ccy: net,
            net_pnl_usd: net !== null && usd !== null ? net * usd : null,
            r_multiple: r,
            r_null_reason: nullReason,
            fees_r: r === null ? null : fees / riskCcy,
            funding_r: r === null ? null : funding / riskCcy,
            holding_minutes: complete ? (exitMs - entryMs) / MINUTE_MS : null,
            bars_in_position: complete ? (exitMs - entryMs) / MINUTE_MS + 1 : null,
            mae_r: exc.mae_r,
            mfe_r: exc.mfe_r,
            excursion_reason: exc.excursion_reason,
            zf_fvg_present: zf ? zf.fvgPresent : null,
            zf_fvg_size_ratio: zf ? zf.fvgSizeRatio : null,
            zf_order_block: zf ? zf.orderBlock : null,
            zf_sweep: zf ? zf.sweep : null,
            zf_legout_volume_ratio: zf ? zf.legOutVolumeRatio : null,
            zf_base_volume_ratio: zf ? zf.baseVolumeRatio : null,
            zf_nested: zf ? zf.nested : null,
        });
    }

    const wasCancelled = (e) => read.cancels.some(c => c.label === e.label && c.time >= e.time &&
        c.time <= e.windowEnd);
    const unmatched = read.entries.filter(e => !matched.has(e));
    const refused = matchRejections(unmatched, rejections);
    anomalies.push(...[...refused].map(([e, r]) => rejectedEntryAnomaly(e, r)));
    anomalies.push(...restingEntryAnomalies(unmatched.filter(e => !wasCancelled(e) && !refused.has(e)), ledger,
        requests, markToMarket, rejections));

    const unfilled = unmatched.map(e => {
        const cancelled = wasCancelled(e);
        const rejection = refused.get(e);
        const decision = decisions.filter(d => d.uid === e.uid && d.time <= e.time).pop();
        return {
            uid: e.uid,
            placed_time: iso(e.time),
            order_type: e.orderType,
            amount: e.amount,
            price: e.price,
            reason: rejection ? `rejected by the broker: ${rejection.reason}` :
                cancelled ? 'cancelled by the engine before it filled' :
                rejections ? 'no fill and no cancel recorded: still resting at the end of the run (no broker ' +
                'rejection was recorded)' :
                'no fill and no cancel recorded: still resting at the end of the run, or rejected by the broker ' +
                '(rejections are not recorded)',
            zone: decision ? decision.zone : null,
            timeframe: decision ? decision.timeframe : null,
        };
    });
    return {trades, unfilled, anomalies};
}

/** Columns of tradelog.csv, in order. */
const CSV_COLUMNS = Object.freeze([
    'trade_id', 'uid', 'instrument', 'side', 'decision_recorded', 'decision_time', 'zone', 'timeframe_role',
    'timeframe', 'curve', 'trend', 'oe_freshness', 'oe_strength', 'oe_time', 'oe_profit_zone', 'oe_score',
    'planned_entry', 'planned_stop', 'planned_target', 'risk_price', 'risk_ccy', 'settlement_currency',
    'entry_time', 'entry_price', 'entry_amount', 'exit_time', 'exit_price', 'exit_reason', 'open_at_end',
    'fees_ccy', 'funding_ccy', 'gross_pnl_ccy', 'net_pnl_ccy', 'net_pnl_usd', 'r_multiple', 'r_null_reason',
    'fees_r', 'funding_r', 'holding_minutes', 'bars_in_position', 'mae_r', 'mfe_r', 'excursion_reason',
    'zf_fvg_present', 'zf_fvg_size_ratio', 'zf_order_block', 'zf_sweep', 'zf_legout_volume_ratio',
    'zf_base_volume_ratio', 'zf_nested',
]);

/**
 * The trade rows as CSV text: a header, then one line per trade. Empty cells are null. `columns` defaults to
 * CSV_COLUMNS; a CME futures run adds `first_hour` (docs/futures-run.md).
 */
function toCsv(trades, columns = CSV_COLUMNS) {
    const lines = [columns.join(',')];
    for (const t of trades) {
        lines.push(columns.map(c => csvCell(t[c])).join(','));
    }
    return lines.join('\n') + '\n';
}

module.exports = {buildTradeLog, toCsv, parseUid, splitLabel, CSV_COLUMNS, MINUTE_MS};
