/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Hand-built bars for the zone-break variant (V03, src/engine/zonebreak.js). One bar per `step` milliseconds.
//
// Supply (RBD): leg-in 100 -> 104, a two-bar base with bodies 104-105 and wicks 103.5-105.5, leg-out 105 -> 101.
//   The engine's spec detection gives: supply, proximal 104 (lowest base body), distal 105.5 (highest high of the base
//   and the first leg-out bar).
// Demand (DBR): the mirror. Leg-in 110 -> 106, base bodies 105-106 with wicks 104.5-106.5, leg-out 106 -> 110.
//   Demand, proximal 106 (highest base body), distal 104.5 (lowest low).
// After the leg-out, `quiet` bars stay clear of the zone, then `breakBar` closes beyond the distal line.

const STEP = 60 * 1000;
// 2024-01-10 00:00 UTC
const T0 = Date.UTC(2024, 0, 10, 0, 0);

/** Builds bars one step apart. */
class Bars {
    constructor(start = T0, step = STEP) {
        this.list = [];
        this.t = start;
        this.step = step;
    }

    add(open, high, low, close) {
        this.list.push({time: this.t, open: open, high: high, low: low, close: close});
        this.t += this.step;
        return this;
    }

    /** An exciting bar from open to close (body = range). */
    move(open, close) {
        return this.add(open, Math.max(open, close), Math.min(open, close), close);
    }

    /** A boring bar: body lo-hi, wicks half a point beyond (body 1, range 2). */
    boring(lo, hi) {
        return this.add(lo, hi + 0.5, lo - 0.5, hi);
    }

    get last() {
        return this.list[this.list.length - 1];
    }
}

/** Supply zone (RBD) and `quiet` bars below it. */
function supplyBars(quiet = 3, start = T0, step = STEP) {
    const b = new Bars(start, step);
    b.move(100, 102).move(102, 104);
    b.boring(104, 105).boring(104, 105);
    b.move(105, 103).move(103, 101);
    for (let i = 0; i < quiet; i++) {
        b.boring(101, 102);
    }
    return b;
}

/** Demand zone (DBR) and `quiet` bars above it. */
function demandBars(quiet = 3, start = T0, step = STEP) {
    const b = new Bars(start, step);
    b.move(110, 108).move(108, 106);
    b.boring(105, 106).boring(105, 106);
    b.move(106, 108).move(108, 110);
    for (let i = 0; i < quiet; i++) {
        b.boring(108, 109);
    }
    return b;
}

module.exports = {STEP, T0, Bars, supplyBars, demandBars};
