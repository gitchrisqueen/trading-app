/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Live-versus-backtest order parity (task E06d) with the partial target on (variant V08b, issue #148). The same
 * comparison as backtest.order-parity.unit.test.js: one seeded bar stream through the real TradingLogic on the
 * simulated path (SimBroker) and on the live path (the Deribit adapter on a fake network), and the two runs' order
 * actions compared. The scenario with the setting off is that file's "spec rules, limit entries".
 */

const {runSimulated, runLive, syntheticReplay, firstDifference} = require('./fixtures/order-parity');

const PT = Object.freeze({atR: 1, fraction: 0.5, breakeven: true});
// Seeds whose bars reach a partial fill followed by a stop edit on master's rules (seed 19 first, 2026-12-03). A rule
// change can move which seed does; the first candidate that reaches both is used, as in the shared parity file
const SEEDS = [19, 30, 24, 13, 14, 15, 27];

const role = (label) => String(label).split('|').pop();

describe('order parity, partial target on', () => {
    let simulated;
    let live;

    beforeAll(async () => {
        const params = {partialTarget: PT};
        let spec = null;
        for (const seed of SEEDS) {
            spec = {replay: syntheticReplay({seed: seed}), params: params};
            simulated = await runSimulated(spec);
            const fills = simulated.result.ledger.filter((e) => e.type === 'fill').map((e) => role(e.label));
            if (fills.includes('ptgt') && simulated.actions.some((a) => a.action === 'edit')) {
                break;
            }
        }
        live = await runLive(spec);
    }, 240000);

    test('the run reaches a partial fill and the stop edit after it (a parity test over neither proves nothing)',
        () => {
            const fills = simulated.result.ledger.filter((e) => e.type === 'fill');
            expect(fills.some((e) => role(e.label) === 'ptgt')).toBe(true);
            expect(simulated.actions.some((a) => a.action === 'edit')).toBe(true);
        });

    test('the live path sends the same order actions as the simulated path', () => {
        expect(firstDifference(simulated.actions, live.actions)).toBeNull();
        expect(live.actions).toEqual(simulated.actions);
    });

    test('the same orders fill the same way (ledger hash)', () => {
        expect(live.result.ledgerHash).toBe(simulated.result.ledgerHash);
    });

    test('the partial leg goes out reduce_only on the wire, and the two target legs never exceed the stop', () => {
        const legs = live.wire.filter((w) => ['private/buy', 'private/sell'].includes(w.method) &&
            ['stop', 'target', 'ptgt'].includes(role(w.params.label)));
        expect(legs.some((w) => role(w.params.label) === 'ptgt')).toBe(true);
        for (const w of legs) {
            expect(w.params.reduce_only).toBe(true);
            expect(w.params.label.length).toBeLessThanOrEqual(64);
        }
        // Each arming sends the stop, then the partial leg, then the final target
        for (let i = 0; i < legs.length; i++) {
            if (role(legs[i].params.label) === 'ptgt') {
                expect(role(legs[i - 1].params.label)).toBe('stop');
                expect(role(legs[i + 1].params.label)).toBe('target');
                expect(legs[i].params.amount + legs[i + 1].params.amount).toBe(legs[i - 1].params.amount);
            }
        }
    });
});
