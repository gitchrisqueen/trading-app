/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The candle and zone rules now live in src/engine/candles.js and src/engine/zones.js (task T17). This class keeps
// its method names and results for existing callers and delegates to those modules.
const candles = require('./engine/candles');
const zones = require('./engine/zones');

class ChartHelper {

    /**
     * Takes array [[high,low,open,close,time],...] as base and returns the minimum low value found
     * @param base
     * @returns {number}
     */
    getMinBaseLow(base) {
        return candles.getMinBaseLow(base);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as base and returns the minimum open or close value found
     * @param base
     * @returns {number}
     */
    getMinBaseBody(base) {
        return candles.getMinBaseBody(base);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as base and returns the maximum high value found
     * @param base
     * @returns {number}
     */
    getMaxBaseHigh(base) {
        return candles.getMaxBaseHigh(base);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as base and returns the maximum open or close value found
     * @param base
     * @returns {number}
     */
    getMaxBaseBody(base) {
        return candles.getMaxBaseBody(base);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as base and returns the half point of the sum of the max base body and the min base body
     * @param base
     * @returns {number}
     */
    getBaseBodyMid(base) {
        return candles.getBaseBodyMid(base);
    }

    /**
     * Takes array [high,low,open,close,time] as bar and returns the absolute value of the difference between the open and close
     * @param bar
     * @returns {number}
     */
    getBarBody(bar) {
        return candles.getBarBody(bar);
    }

    /**
     * Takes array [high,low,open,close,time] as bar and returns the absolute value of the difference between the high and low
     * @param bar
     * @returns {number}
     */
    getBarRange(bar) {
        return candles.getBarRange(bar);
    }

    /**
     * Takes array [high,low,open,close,time] as bar and returns true if the bar body is <= 50% of the bar range
     * @param bar
     * @returns {boolean}
     */
    isBoringBar(bar) {
        return candles.isBoringBar(bar);
    }

    /**
     * Takes array [high,low,open,close,time] as bar and returns true if the bar body is > 50% of the bar range
     * @param bar
     * @returns {boolean}
     */
    isExcitingBar(bar) {
        return candles.isExcitingBar(bar);
    }

    /**
     * Returns array with distal,proximal,isSupply,isDemand properties for the given zone
     * @param zone
     * @param currentPrice
     * @returns {{distal: number, proximal: number, isDemand: boolean, isSupply: boolean}}
     */
    getZoneProperties(zone, currentPrice) {
        return zones.getZoneProperties(zone, currentPrice);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as base and returns true if the proximal line is above the given currentPrice
     * @param base
     * @param currentPrice
     * @returns {boolean}
     */
    isSupply(base, currentPrice) {
        return zones.isSupply(base, currentPrice);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as base and returns true if the proximal line is below the given currentPrice
     * @param base
     * @param currentPrice
     * @returns {boolean}
     */
    isDemand(base, currentPrice) {
        return zones.isDemand(base, currentPrice);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as zone and returns the the time as milliseconds of the first bar within the zone
     * @param zone
     * @returns {number}
     */
    getZoneTimeStampMilli(zone) {
        return candles.getZoneTimeStampMilli(zone);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as zone and returns the the time as seconds of the first bar within the zone
     * @param zone
     * @returns {number}
     */
    getZoneTimeStampSeconds(zone) {
        return candles.getZoneTimeStampSeconds(zone);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as zone and returns the the time as minutes of the first bar within the zone
     * @param zone
     * @returns {number}
     */
    getZoneTimeStampMinutes(zone) {
        return candles.getZoneTimeStampMinutes(zone);
    }

    /**
     * Takes array [[high,low,open,close,time],...] as bars and returns a Map that contains bases with length >= baseMinSize and mapped by their base time (first bar time)
     * @param bars
     * @param baseMinSize
     * @returns {Map<any, any>}
     */
    discoverBasesFromBars(bars, baseMinSize = 2) {
        return zones.discoverBasesFromBars(bars, baseMinSize);
    }
}

module.exports = ChartHelper;