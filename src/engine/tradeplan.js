/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Trade plan for a zone: entry, stop and target, the bracket order object, its uid and label, and
// reward-to-risk. Pure functions. Moved from `src/tradinglogic.js` (task T17) with the same results: the ratio
// is floored (KNOWN DEFECT, fixed by T18).

const zones = require('./zones');
const candles = require('./candles');

/**
 * A blank BUY and SELL bracket order.
 * @param {{buylimit: string, selllimit: string, buystopmarket: string, sellstopmarket: string}} orderTypes
 * @param {number} tradeSize - starting trade size (the contract multiple)
 * @returns {{BUY: Object, SELL: Object}}
 */
function getBracketOrderBlank(orderTypes, tradeSize) {
    return {
        BUY: {
            target: {
                price: 0,
                orderType: orderTypes.selllimit,
                chartText: 'ST',
            },
            entry: {
                price: 0,
                orderType: orderTypes.buylimit,
                chartText: 'BE',
            },
            stop: {
                price: 0,
                orderType: orderTypes.sellstopmarket,
                chartText: 'SS',
            },
            text: "Buy Order Entry",
            status: {
                pending: 'pending',
                open: 'open',
                closed: 'closed'
            },
            direction: "buy",
            entryPrice: 0,
            exitPrice: 0,
            tradeSize: tradeSize,
            oddsEnhancer: {
                freshness: 0,
                strength: 0,
                time: 0,
                profitZone: 0
            }
        },
        SELL: {
            target: {
                price: 0,
                orderType: orderTypes.buylimit,
                chartText: 'BT',
            },
            entry: {
                price: 0,
                orderType: orderTypes.selllimit,
                chartText: 'SE',
            },
            stop: {
                price: 0,
                orderType: orderTypes.buystopmarket,
                chartText: 'BS',
            },
            text: "Sell Order Entry",
            status: {
                pending: 'pending',
                open: 'open',
                closed: 'closed'
            },
            direction: "sell",
            entryPrice: 0,
            exitPrice: 0,
            tradeSize: tradeSize,
            oddsEnhancer: {
                freshness: 0,
                strength: 0,
                time: 0,
                profitZone: 0
            }
        }
    };
}

/**
 * A bracket order built on a blank BUY or SELL side. As before T17 the result inherits from `buysell` and the
 * prices are written into the blank's own stop, entry and target objects.
 * @param {Object} buysell - `getBracketOrderBlank(...).BUY` or `.SELL`
 * @param {number} stop
 * @param {number} entry
 * @param {number} target
 * @param {Object} calculatedOddEnhancers
 * @param {string} pendingStatus - the status a new order gets
 * @returns {Object}
 */
function createCompleteBracketOrder(buysell, stop, entry, target, calculatedOddEnhancers, pendingStatus) {
    let myOrder = Object.create(buysell);

    myOrder.stop.price = stop;
    myOrder.entry.price = entry;
    myOrder.target.price = target;
    myOrder.status = pendingStatus;
    myOrder.oddsEnhancer = calculatedOddEnhancers;

    return myOrder;
}

/**
 * Entry (proximal), stop (distal) and risk for a trade from a zone.
 * @param {Array<Object>} zone
 * @param {number} currentPrice
 * @returns {{entry: number, stop: number, risk: number, entryZoneTimeStampMilli: number}}
 */
function getEntryAndStop(zone, currentPrice) {
    let zoneProperties = zones.getZoneProperties(zone, currentPrice);
    let stop = zoneProperties['distal'];
    let entry = zoneProperties['proximal'];
    return {
        entry: entry,
        stop: stop,
        risk: Math.abs(entry - stop),
        entryZoneTimeStampMilli: candles.getZoneTimeStampMilli(zone)
    };
}

/**
 * The trade order (a bracket order with its zone times) for an entry zone and its opposing (target) zone.
 * The direction is buy when the stop is below the target.
 * @param {{entry: number, stop: number, entryZoneTimeStampMilli: number}} entryAndStop
 * @param {Array<Object>} opposingZone
 * @param {number} currentPrice
 * @param {Object} oddsEnhancers
 * @param {{BUY: Object, SELL: Object}} blank - `getBracketOrderBlank(...)`
 * @param {string} pendingStatus
 * @returns {{entryZoneTimeStampMilli: number, targetZoneTimeStampMilli: number, bracketOrder: Object}}
 */
function buildTradeOrder(entryAndStop, opposingZone, currentPrice, oddsEnhancers, blank, pendingStatus) {
    let opposingZoneProperties = zones.getZoneProperties(opposingZone, currentPrice);
    let target = opposingZoneProperties['proximal'];
    let stop = entryAndStop.stop;
    let entry = entryAndStop.entry;
    let tradeOrder = {
        'entryZoneTimeStampMilli': entryAndStop.entryZoneTimeStampMilli,
        'targetZoneTimeStampMilli': candles.getZoneTimeStampMilli(opposingZone)
    };
    if (stop < target) {
        tradeOrder['bracketOrder'] = createCompleteBracketOrder(blank.BUY, stop, entry, target, oddsEnhancers,
            pendingStatus);
    } else {
        tradeOrder['bracketOrder'] = createCompleteBracketOrder(blank.SELL, stop, entry, target, oddsEnhancers,
            pendingStatus);
    }
    return tradeOrder;
}

/**
 * @param {Object} bo - bracket order
 * @returns {number} |entry - stop|
 */
function getBORisk(bo) {
    return Math.abs(bo.entry.price - bo.stop.price);
}

/**
 * @param {Object} bo - bracket order
 * @returns {number} |entry - target|
 */
function getBOReward(bo) {
    return Math.abs(bo.entry.price - bo.target.price);
}

/**
 * Reward-to-risk, floored (KNOWN DEFECT, fixed by T18).
 * @param {Object} bo - bracket order
 * @returns {number}
 */
function getBORRratio(bo) {
    return Math.floor(getBOReward(bo) / getBORisk(bo));
}

/**
 * The bracket uid: `S:<stop>|E:<entry>|T:<target>|<target zone seconds>|<entry zone seconds>`.
 * @param {Object} bracketOrder
 * @param {number} targetZoneTimeStampMilli
 * @param {number} entryZoneTimeStampMilli
 * @returns {string}
 */
function getBOUID(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli) {
    let sp = bracketOrder.stop.price;
    let ep = bracketOrder.entry.price;
    let tp = bracketOrder.target.price;
    let targetZoneTimeStamp = targetZoneTimeStampMilli / 1000;
    let entryZoneTimeStamp = entryZoneTimeStampMilli / 1000;
    return `S:${sp}|E:${ep}|T:${tp}|${targetZoneTimeStamp}|${entryZoneTimeStamp}`;
}

/**
 * Parse an order label `<uid>|<role>` back into its prices and zone times. Prices stay strings.
 * @param {string} orderLabel
 * @returns {Object}
 */
function getBracketOrderLabelAsArray(orderLabel) {
    let [sp, ep, tp, targetZoneTimeStamp, entryZoneTimeStamp, ordertype] = orderLabel.split('|');
    sp = sp.slice(2);
    ep = ep.slice(2);
    tp = tp.slice(2);

    return {
        stopPrice: sp,
        entryPrice: ep,
        targetPrice: tp,
        targetZoneTimeStampMilli: targetZoneTimeStamp * 1000,
        entryZoneTimeStampMili: entryZoneTimeStamp * 1000,
        targetZoneTimeStamp: targetZoneTimeStamp,
        entryZoneTimeStamp: entryZoneTimeStamp,
        orderType: ordertype
    };
}

module.exports = {
    getBracketOrderBlank,
    createCompleteBracketOrder,
    getEntryAndStop,
    buildTradeOrder,
    getBORisk,
    getBOReward,
    getBORRratio,
    getBOUID,
    getBracketOrderLabelAsArray
};
