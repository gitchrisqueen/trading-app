/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// T20 (issue #65): the pure freshness functions in src/engine/freshness.js, on hand-built candles. Spec section 5:
// a visit is a run of consecutive bars that overlap the zone; counting starts after the leg-out ends; 0 visits
// scores 3, 1 scores 1.5, 2 or more scores 0.

const freshness = require('../src/engine/freshness');
const {createParams, DEFAULT_PARAMS} = require('../src/engine/params');

const MINUTE = 60 * 1000;
const bar = (i, open, high, low, close) => ({time: i * MINUTE, open, high, low, close});

// A demand zone: proximal 92, distal 88, so it spans 88 to 92. Base bars 2-3, the leg-out ends at bar 5.
const BASE = [bar(2, 92, 94, 89, 91), bar(3, 91, 93, 88, 92)];
const ZONE = Object.assign(BASE.slice(), {zoneType: 'demand', proximal: 92, distal: 88, legOutEndTime: 5 * MINUTE});
const HEAD = [
    bar(0, 110, 111, 100, 101),
    bar(1, 101, 102, 91, 92),
    BASE[0],
    BASE[1],
    bar(4, 92, 102, 91, 101),    // leg-out; its low 91 is inside the zone but it is not after the leg-out
    bar(5, 101, 112, 100, 111)   // leg-out ends here
];
const ABOVE = (i) => bar(i, 111, 112, 104, 105);      // low 104: touches nothing
const WICK_IN = (i) => bar(i, 111, 112, 90, 110);     // wick into the zone, body above it
const BODY_IN = (i) => bar(i, 93, 93.5, 89, 92);      // body and wick inside
const P = createParams();

const visits = (tail, p = P, zone = ZONE) => freshness.countVisits(zone, HEAD.concat(tail), p);

describe('countVisits (spec)', () => {
    test('no return: 0 visits', () => {
        expect(visits([])).toBe(0);
        expect(visits([ABOVE(6), ABOVE(7)])).toBe(0);
    });

    test('a wick-only touch is a visit by default (freshnessTouch wick)', () => {
        expect(visits([WICK_IN(6)])).toBe(1);
    });

    test('a wick-only touch is not a visit when only the body counts', () => {
        expect(visits([WICK_IN(6)], createParams({freshnessTouch: 'body'}))).toBe(0);
        expect(visits([BODY_IN(6)], createParams({freshnessTouch: 'body'}))).toBe(1);
    });

    test('a body visit counts under both settings', () => {
        expect([visits([ABOVE(6), BODY_IN(7), ABOVE(8)]),
            visits([ABOVE(6), BODY_IN(7), ABOVE(8)], createParams({freshnessTouch: 'body'}))]).toEqual([1, 1]);
    });

    test('several consecutive bars inside the zone are one visit', () => {
        expect(visits([ABOVE(6), BODY_IN(7), BODY_IN(8), WICK_IN(9), ABOVE(10)])).toBe(1);
    });

    test('price must leave the zone completely before a new visit starts', () => {
        expect(visits([BODY_IN(6), WICK_IN(7), BODY_IN(8)])).toBe(1);
        expect(visits([BODY_IN(6), ABOVE(7), BODY_IN(8)])).toBe(2);
        expect(visits([BODY_IN(6), ABOVE(7), BODY_IN(8), ABOVE(9), WICK_IN(10)])).toBe(3);
    });

    test('a visit in progress at the newest bar counts', () => {
        expect(visits([ABOVE(6), BODY_IN(7)])).toBe(1);
    });

    test('a bar that spans the whole zone is a visit, and a bar that touches a line exactly is one', () => {
        expect(visits([bar(6, 100, 112, 80, 85)])).toBe(1);
        expect(visits([bar(6, 100, 112, 92, 105)])).toBe(1);   // low exactly on the proximal line
        expect(visits([bar(6, 100, 112, 92.5, 105)])).toBe(0); // just above it
    });

    test('a gap over the zone is not a visit', () => {
        expect(visits([bar(6, 85, 87, 80, 81)])).toBe(0);
    });

    test('counting starts after the leg-out ends, not after the base', () => {
        // Bars 4 and 5 (the leg-out) reach into the zone; counting from the base would see one visit
        expect(freshness.countVisits(ZONE, HEAD, P)).toBe(0);
        const noLegOutEnd = Object.assign(BASE.slice(), {proximal: 92, distal: 88});
        // A plain base (no leg-out time) skips the exciting bars that follow it, so the same answer
        expect(freshness.countVisits(noLegOutEnd, HEAD, P)).toBe(0);
    });

    test('a leg-out that is still growing adds no visit', () => {
        const growing = Object.assign(BASE.slice(), {proximal: 92, distal: 88, legOutEndTime: 4 * MINUTE});
        expect(freshness.countVisits(growing, HEAD.slice(0, 5), P)).toBe(0);
        // The bar 5 low (100) is above the zone, so it is not a visit either way
        expect(freshness.countVisits(growing, HEAD, P)).toBe(0);
    });

    test('a plain base uses its body lines (the legacy zone detection draws them there)', () => {
        const plain = BASE.slice(); // bodies 91 to 92
        const wickBelowBody = HEAD.concat([bar(6, 111, 112, 89.5, 110)]); // reaches 89.5, below the body lines
        expect(freshness.countVisits(plain, wickBelowBody, P)).toBe(1); // the wick spans down through 91 to 92
        const gapAbove = HEAD.concat([bar(6, 111, 112, 92.5, 110)]);
        expect(freshness.countVisits(plain, gapAbove, P)).toBe(0);
    });

    test('a supply zone is read from its own lines', () => {
        const supply = Object.assign([bar(2, 108, 112, 107, 109)], {zoneType: 'supply', proximal: 108, distal: 112,
            legOutEndTime: 5 * MINUTE});
        const head = [bar(0, 90, 101, 89, 100), bar(1, 100, 110, 99, 109), supply[0], bar(4, 109, 110, 99, 100),
            bar(5, 100, 101, 90, 91)];
        expect(freshness.countVisits(supply, head, P)).toBe(0);
        expect(freshness.countVisits(supply, head.concat([bar(6, 95, 108.5, 94, 96)]), P)).toBe(1);
    });
});

describe('scores and the one definition of fresh', () => {
    test('scoreVisits: 0 is 3, 1 is 1.5, 2 or more is 0 (image29)', () => {
        expect([0, 1, 2, 3, 10].map((n) => freshness.scoreVisits(n))).toEqual([3, 1.5, 0, 0, 0]);
    });

    test('isFreshVisits: only an untouched zone is fresh by default; freshMaxVisits widens it', () => {
        expect([0, 1, 2].map((n) => freshness.isFreshVisits(n))).toEqual([true, false, false]);
        expect([0, 1, 2].map((n) => freshness.isFreshVisits(n, 1))).toEqual([true, true, false]);
    });

    test('assess gives the visit count, the fresh flag and the score from the same count', () => {
        const bars = HEAD.concat([BODY_IN(6), ABOVE(7)]);
        expect(freshness.assess(ZONE, bars, P)).toEqual({count: 1, fresh: false, score: 1.5});
        expect(freshness.assess(ZONE, HEAD, P)).toEqual({count: 0, fresh: true, score: 3});
    });

    test('assess under legacy rules gives the legacy touch count and no score', () => {
        const legacy = createParams({freshnessRules: 'legacy'});
        const got = freshness.assess(BASE, HEAD.concat([bar(6, 93, 93.5, 89, 92)]), legacy);
        expect(got).toEqual({count: 2, fresh: false, score: null});
    });

    test('the defaults are the spec rules, wick touches, and no visit allowed for fresh', () => {
        expect(DEFAULT_PARAMS).toMatchObject({freshnessRules: 'spec', freshnessTouch: 'wick', freshMaxVisits: 0});
    });
});

describe('incremental counting', () => {
    test('advancing one bar at a time gives the full count, and old bars are not read again', () => {
        const series = HEAD.concat([ABOVE(6), BODY_IN(7), BODY_IN(8), ABOVE(9), WICK_IN(10), ABOVE(11)]);
        const tracker = freshness.createTracker(ZONE, P);
        const seen = [];
        for (let n = HEAD.length; n <= series.length; n++) {
            freshness.advanceTracker(tracker, series.slice(0, n), ZONE, P);
            seen.push(tracker.visits);
        }
        expect(seen).toEqual([0, 0, 1, 1, 1, 2, 2]);
        expect(tracker.visits).toBe(freshness.countVisits(ZONE, series, P));
    });

    test('the bar in progress can change: the tracker examines it again', () => {
        const tracker = freshness.createTracker(ZONE, P);
        freshness.advanceTracker(tracker, HEAD.concat([ABOVE(6)]), ZONE, P);
        expect(tracker.visits).toBe(0);
        // Bar 6 gets a lower low while it forms: now a visit
        freshness.advanceTracker(tracker, HEAD.concat([WICK_IN(6)]), ZONE, P);
        expect(tracker.visits).toBe(1);
        // And back out again (a revised bar), the visit goes away with it
        freshness.advanceTracker(tracker, HEAD.concat([ABOVE(6)]), ZONE, P);
        expect(tracker.visits).toBe(0);
    });

    test('a tracker given only the bars from its last bar on gives the same answer (old bars evicted)', () => {
        const series = HEAD.concat([ABOVE(6), BODY_IN(7), ABOVE(8)]);
        const tracker = freshness.createTracker(ZONE, P);
        freshness.advanceTracker(tracker, series.slice(0, 8), ZONE, P);
        const later = series.concat([BODY_IN(9), ABOVE(10)]);
        freshness.advanceTracker(tracker, later.slice(7), ZONE, P); // starts at the last bar it examined
        expect(tracker.visits).toBe(freshness.countVisits(ZONE, later, P));
    });

    test('visitsOf keeps one tracker per zone and rebuilds it when the zone or a setting changes', () => {
        const trackers = new Map();
        const bars = HEAD.concat([WICK_IN(6)]);
        expect(freshness.visitsOf(ZONE, bars, P, trackers)).toBe(1);
        const first = trackers.get(ZONE[0].time);
        expect(freshness.visitsOf(ZONE, bars, P, trackers)).toBe(1);
        expect(trackers.get(ZONE[0].time)).toBe(first);
        expect(freshness.visitsOf(ZONE, bars, createParams({freshnessTouch: 'body'}), trackers)).toBe(0);
        expect(trackers.get(ZONE[0].time)).not.toBe(first);
    });

    test('property: incremental counting equals a full recount on random series', () => {
        let seed = 12345;
        const random = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        for (let run = 0; run < 300; run++) {
            const touch = random() < 0.5 ? 'wick' : 'body';
            const p = createParams({freshnessTouch: touch});
            const tail = [];
            let price = 100;
            const length = 5 + Math.floor(random() * 60);
            for (let i = 0; i < length; i++) {
                price = Math.max(70, Math.min(130, price + (random() - 0.5) * 14));
                const open = price;
                const close = price + (random() - 0.5) * 10;
                const high = Math.max(open, close) + random() * 4;
                const low = Math.min(open, close) - random() * 4;
                tail.push(bar(6 + i, open, high, low, close));
                price = close;
            }
            const full = HEAD.concat(tail);
            const expected = freshness.countVisits(ZONE, full, p);
            // Advance in random chunks, sometimes re-feeding the newest bar with a revised value first
            const tracker = freshness.createTracker(ZONE, p);
            let upTo = HEAD.length;
            while (upTo < full.length) {
                upTo = Math.min(full.length, upTo + 1 + Math.floor(random() * 4));
                const part = full.slice(0, upTo);
                if (random() < 0.3) {
                    const last = part[part.length - 1];
                    const draft = Object.assign({}, last, {low: last.low + 8, high: last.high + 8});
                    freshness.advanceTracker(tracker, part.slice(0, -1).concat([draft]), ZONE, p);
                }
                // Sometimes give only the bars from the tracker's last bar on (history evicted)
                const from = random() < 0.4 ? Math.max(0, part.findIndex((b) => b.time >= tracker.lastTime)) : 0;
                freshness.advanceTracker(tracker, part.slice(from), ZONE, p);
                expect(tracker.visits).toBe(freshness.countVisits(ZONE, part, p));
            }
            expect(tracker.visits).toBe(expected);
        }
    });
});

describe('bars given as a function (a bar series answers with a search)', () => {
    const series = HEAD.concat([ABOVE(6), BODY_IN(7), ABOVE(8)]);
    const from = (time) => series.filter((b) => b.time >= time);

    test('countVisits, visitsOf and assess read the bars from the function', () => {
        expect(freshness.countVisits(ZONE, from, P)).toBe(1);
        const trackers = new Map();
        expect(freshness.visitsOf(ZONE, from, P, trackers)).toBe(1);
        expect(trackers.get(ZONE[0].time).lastTime).toBe(8 * MINUTE);
        expect(freshness.assess(ZONE, from, P, trackers)).toEqual({count: 1, fresh: false, score: 1.5});
    });

    test('the function is asked for the bars from the last one examined on', () => {
        const asked = [];
        const spy = (time) => {
            asked.push(time);
            return from(time);
        };
        const trackers = new Map();
        freshness.assess(ZONE, spy, P, trackers);
        freshness.assess(ZONE, spy, P, trackers);
        expect(asked).toEqual([5 * MINUTE, 8 * MINUTE]);
    });

    test('legacy rules read the bars from the zone end through the function too', () => {
        const legacy = createParams({freshnessRules: 'legacy'});
        const got = freshness.assess(BASE, from, legacy);
        expect(got.score).toBeNull();
        expect(got.count).toBe(freshness.assess(BASE, series, legacy).count);
    });

    test('a plain base skips only the exciting bars that follow it at once', () => {
        const plain = BASE.slice();
        // bar 4 exciting (skipped), bar 5 boring above the zone, bar 6 exciting but reaching into the zone: a visit
        const bars = HEAD.slice(0, 5).concat([bar(5, 105, 106, 104, 105), bar(6, 105, 106, 90, 91)]);
        expect(freshness.countVisits(plain, bars, P)).toBe(1);
    });
});
