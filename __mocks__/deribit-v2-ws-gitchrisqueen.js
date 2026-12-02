/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */
// will import this named export into your test file:
//'use strict';

const Connection = jest.createMockFromModule('deribit-v2-ws-gitchrisqueen');

Connection.get_tradingview_chart_data = jest.fn().mockImplementation((a, b, c, d) => {
    return Promise.resolve({result: {status: 'no_data'}});
}).mockName('Connection.get_tradingview_chart_data');

// Test helpers: make the next get_tradingview_chart_data call resolve or reject with a value.
Connection.__chartDataResolveOnce = (value) => Connection.get_tradingview_chart_data.mockResolvedValueOnce(value);
Connection.__chartDataRejectOnce = (error) => Connection.get_tradingview_chart_data.mockRejectedValueOnce(error);

Connection.get_open_orders_by_instrument = jest.fn().mockImplementation((a, b) => {
    return Promise.resolve({result: []});
}).mockName('Connection.get_open_orders_by_instrument');

Connection.getPosition = jest.fn().mockImplementation((a) => {
    return new Promise(r => {
        r([]);
    });
}).mockName('Connection.getPosition');

Connection.get_ticker = jest.fn().mockImplementation((a) => {
    return Promise.resolve({result: {}});
}).mockName('Connection.get_ticker');

Connection.subscribe = jest.fn().mockImplementation((a, b) => {
    return new Promise(r => {
        r('done');
    });
    // done
}).mockName('Connection.subscribe');

Connection.on = jest.fn().mockImplementation((a, b) => {
    return new Promise(r => {
        r('done');
    });
    // done
}).mockName('Connection.on');

// Instances come from `new Connection()`, so the stubs must also live on the
// prototype; the static copies above are kept for existing callers.
for (const name of ['get_tradingview_chart_data', 'get_open_orders_by_instrument', 'getPosition',
    'get_ticker', 'subscribe', 'on']) {
    Connection.prototype[name] = Connection[name];
}

module.exports = Connection;
