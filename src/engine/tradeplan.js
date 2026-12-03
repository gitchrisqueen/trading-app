/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Trade plan for a zone: entry, stop and target, the bracket order object, its uid and label, and
// reward-to-risk. Pure functions. Moved from `src/tradinglogic.js` (task T17). The ratio is the raw ratio since T18.
// Since T19 a bracket with its stop or target on the wrong side of its entry is refused.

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
 * Entry (proximal), stop (distal) and risk for a trade from a zone. A spec zone also gives its fixed type.
 * @param {Array<Object>} zone
 * @param {number} currentPrice
 * @returns {{entry: number, stop: number, risk: number, entryZoneTimeStampMilli: number,
 *          zoneType: (string|undefined)}}
 */
function getEntryAndStop(zone, currentPrice) {
    let zoneProperties = zones.getZoneProperties(zone, currentPrice);
    let stop = zoneProperties['distal'];
    let entry = zoneProperties['proximal'];
    let entryAndStop = {
        entry: entry,
        stop: stop,
        risk: Math.abs(entry - stop),
        entryZoneTimeStampMilli: candles.getZoneTimeStampMilli(zone)
    };
    if (zones.isSpecZone(zone)) {
        entryAndStop.zoneType = zone.zoneType;
    }
    return entryAndStop;
}

/**
 * Why a bracket is on the wrong side, or null when it is sound. A buy needs stop < entry < target; a sell needs
 * target < entry < stop.
 * @param {string} direction - 'buy' or 'sell'
 * @param {number} stop
 * @param {number} entry
 * @param {number} target
 * @returns {string|null}
 */
function checkBracketSides(direction, stop, entry, target) {
    let buy = direction === 'buy';
    if (buy ? !(stop < entry) : !(stop > entry)) {
        return `${direction} bracket refused: stop ${stop} is not ${buy ? 'below' : 'above'} entry ${entry}`;
    }
    if (buy ? !(target > entry) : !(target < entry)) {
        return `${direction} bracket refused: target ${target} is not ${buy ? 'above' : 'below'} entry ${entry}`;
    }
    return null;
}

/**
 * The trade order (a bracket order with its zone times) for an entry zone and its opposing (target) zone.
 * The direction comes from the entry zone's type when it has one (demand buys, supply sells); for a legacy base
 * it is buy when the stop is below the target. A bracket whose stop or target is on the wrong side of its entry
 * is refused: the result is false and `onRefused` gets the reason.
 * @param {{entry: number, stop: number, entryZoneTimeStampMilli: number, zoneType: (string|undefined)}}
 *        entryAndStop
 * @param {Array<Object>} opposingZone
 * @param {number} currentPrice
 * @param {Object} oddsEnhancers
 * @param {{BUY: Object, SELL: Object}} blank - `getBracketOrderBlank(...)`
 * @param {string} pendingStatus
 * @param {function(string): void} [onRefused]
 * @returns {{entryZoneTimeStampMilli: number, targetZoneTimeStampMilli: number, bracketOrder: Object}|false}
 */
function buildTradeOrder(entryAndStop, opposingZone, currentPrice, oddsEnhancers, blank, pendingStatus,
                         onRefused) {
    let opposingZoneProperties = zones.getZoneProperties(opposingZone, currentPrice);
    let target = opposingZoneProperties['proximal'];
    let stop = entryAndStop.stop;
    let entry = entryAndStop.entry;
    let buy;
    if (entryAndStop.zoneType !== undefined) {
        buy = entryAndStop.zoneType === zones.ZONE_TYPE.DEMAND;
    } else {
        buy = stop < target;
    }
    let refusal = checkBracketSides(buy ? 'buy' : 'sell', stop, entry, target);
    if (refusal !== null) {
        if (onRefused) {
            onRefused(refusal);
        }
        return false;
    }
    let tradeOrder = {
        'entryZoneTimeStampMilli': entryAndStop.entryZoneTimeStampMilli,
        'targetZoneTimeStampMilli': candles.getZoneTimeStampMilli(opposingZone)
    };
    tradeOrder['bracketOrder'] = createCompleteBracketOrder(buy ? blank.BUY : blank.SELL, stop, entry, target,
        oddsEnhancers, pendingStatus);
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
 * Reward-to-risk, the raw ratio (not floored: 2.5 stays 2.5). Round it only for a log line.
 * @param {Object} bo - bracket order
 * @returns {number}
 */
function getBORRratio(bo) {
    return getBOReward(bo) / getBORisk(bo);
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
    checkBracketSides,
    buildTradeOrder,
    getBORisk,
    getBOReward,
    getBORRratio,
    getBOUID,
    getBracketOrderLabelAsArray
};
