/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #252: a trail or breakeven stop edit that keeps failing (TradeManager.moveStop). The engine retries on every
// poll; the alert line is throttled (failures 1, 3, 10, then every 10th), names the exchange error, and at 10 in a
// row the failure escalates: one BRACKET ESCALATION line and a risk-limit halt ('failed-stop-edits'), which refuses
// new entries while the old stop keeps protecting the open position (docs/risk-limits.md). Fake connector only.

const {makeLogic} = require('./fixtures/harness');

const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';
const ORDER = UID + '|stop';
const RATE_LIMIT = {code: 10028, message: 'too_many_requests'};

describe('repeated stop-edit failures (issue #252)', () => {
    let errorSpy;
    const lines = (tag) => errorSpy.mock.calls.map((c) => c[0] + '').filter((m) => m.includes(tag));
    const alerts = () => lines('BRACKET ALERT').filter((m) => / failed: .* in a row\)/.test(m));
    const counts = () => alerts().map((m) => Number(m.match(/\((\d+) in a row\)/)[1]));

    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        errorSpy.mockRestore();
    });

    async function fail(tl, times) {
        for (let i = 0; i < times; i++) {
            await expect(tl.moveStop(UID, ORDER, 30, 9900, 10000)).resolves.toBe(false);
        }
    }

    test('every failure is retried; the alert prints on failures 1, 3, 10, then every 10th', async () => {
        const {tl, connector} = makeLogic({connector: {editStopRefusal: RATE_LIMIT}});
        await fail(tl, 25);
        expect(connector.callsTo('editStopOrder')).toHaveLength(25);
        expect(counts()).toEqual([1, 3, 10, 20]);
        expect(tl.tradeManager._stopEditFailures.get(UID)).toBe(25);
    });

    test('the alert line names the exchange error code and message', async () => {
        const {tl} = makeLogic({connector: {editStopRefusal: RATE_LIMIT}});
        await fail(tl, 1);
        expect(alerts()).toEqual([expect.stringContaining(
            `UID ${UID} | Stop edit 9900 -> 10000 failed: refused, exchange error 10028 too_many_requests` +
            ' (1 in a row).')]);
    });

    test('an error kept for another order, or none at all, shows the plain refusal', async () => {
        const {tl, connector} = makeLogic();
        connector.editStopOrder = jest.fn(async () => false);
        connector.lastStopEditError = {orderId: 'another', code: 10010, message: 'already_closed'};
        await fail(tl, 1);
        connector.lastStopEditError = null;
        await fail(tl, 2);
        expect(alerts().map((m) => m.match(/failed: (.*) \(\d+ in a row\)/)[1])).toEqual(['refused', 'refused']);
    });

    test('an error without a code (a lost connection) is shown without the word exchange', async () => {
        const {tl} = makeLogic({connector: {editStopRefusal: {code: null, message: 'connection lost'}}});
        await fail(tl, 1);
        expect(alerts()[0]).toContain('failed: refused, error connection lost (1 in a row)');
    });

    test('an exchange message is kept to one short line on the alert', async () => {
        const {tl} = makeLogic({connector: {editStopRefusal: {code: 11044, message: 'bad\nstate ' + 'x'.repeat(300)}}});
        await fail(tl, 1);
        const reason = alerts()[0].match(/failed: (.*) \(1 in a row\)/)[1];
        expect(reason).toMatch(/^refused, exchange error 11044 bad state x+$/);
        expect(reason.length).toBe('refused, exchange error 11044 '.length + 200);
    });

    test('at 10 in a row: one BRACKET ESCALATION line and a halt of new entries; not before', async () => {
        const {tl} = makeLogic({connector: {editStopRefusal: RATE_LIMIT}});
        await fail(tl, 9);
        expect(lines('BRACKET ESCALATION')).toHaveLength(0);
        expect(tl.riskLimits.isHalted()).toBe(false);
        await fail(tl, 1);
        expect(lines('BRACKET ESCALATION')).toEqual([expect.stringContaining(
            `UID ${UID} | Stop edit 9900 -> 10000 failed 10 times in a row (last: refused, exchange error 10028` +
            ' too_many_requests). Halting new entries (risk limit failed-stop-edits);' +
            ' the old stop stays and every poll retries.')]);
        expect(tl.riskLimits.getHalt()).toMatchObject({limit: 'failed-stop-edits', threshold: '10'});
        expect(tl.entryRiskRefusal()).toMatch(/halted \(failed-stop-edits/);
        await fail(tl, 15);
        expect(lines('BRACKET ESCALATION')).toHaveLength(1);
    });

    test('a halt cleared while the edits still fail is set again on the next failure', async () => {
        const {tl} = makeLogic({connector: {editStopRefusal: RATE_LIMIT}});
        await fail(tl, 10);
        tl.riskLimits.state.halt = null;
        await fail(tl, 1);
        expect(tl.riskLimits.getHalt()).toMatchObject({limit: 'failed-stop-edits'});
        expect(lines('BRACKET ESCALATION')).toHaveLength(2);
    });

    test('a success ends the streak: the count resets and one line says how many failed before', async () => {
        const {tl, connector} = makeLogic({connector: {editStopRefusal: RATE_LIMIT}});
        await fail(tl, 4);
        connector.editStopRefusal = null;
        await expect(tl.moveStop(UID, ORDER, 30, 9900, 10000)).resolves.toBe(true);
        expect(tl.tradeManager._stopEditFailures.has(UID)).toBe(false);
        expect(lines('BRACKET ALERT').filter((m) => m.includes('accepted'))).toEqual([expect.stringContaining(
            `UID ${UID} | Stop edit 9900 -> 10000 accepted after 4 failures in a row.`)]);
        connector.editStopRefusal = RATE_LIMIT;
        await fail(tl, 1);
        expect(counts()).toEqual([1, 3, 1]);
    });

    test('with no risk limits on the host, the escalation line still prints', async () => {
        const {tl} = makeLogic({connector: {editStopRefusal: RATE_LIMIT}});
        tl.riskLimits = null;
        await fail(tl, 11);
        expect(lines('BRACKET ESCALATION')).toEqual([expect.stringContaining('no risk limits to halt')]);
    });
});
