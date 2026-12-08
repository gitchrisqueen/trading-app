/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

jest.mock('deribit-v2-ws-gitchrisqueen');
const Connection = require('deribit-v2-ws-gitchrisqueen');
const Deribit = require('../src/deribit');

let dbit, mc, debug = false;
//mc = new Connection();
//console.log(mc);
//dbit = new Deribit(mc, debug);

beforeAll(() => {
    mc = new Connection();
    //console.log(mc);
    dbit = new Deribit(mc, debug);
});

afterAll(() => {
    //return dbit.disconnect();
});

describe('constructor() tests', () => {

    test('expects to have property _deribitApi', () => {
        expect(dbit).toHaveProperty('_deribitApi');
        expect(dbit._deribitApi).toEqual(mc);
    });

    test('expects to have property _debug', () => {
        expect(dbit).toHaveProperty('_debug');
        expect(dbit._debug).toEqual(debug);
    });


    test('expects to have property defaultPosition', () => {
        expect(dbit).toHaveProperty('defaultPosition');
        expect(dbit).toHaveProperty('defaultPosition.leverage', 1);
        expect(dbit).toHaveProperty('defaultPosition.size', 0);
        expect(dbit).toHaveProperty('defaultPosition.floating_profit_loss', 0);
        expect(dbit.getOrderTypes()).toBe(dbit.orderTypes);
    });

    test('expects to have property instruments', () => {
        expect(dbit).toHaveProperty('instruments');
    });

    test('expects to have property currentPriceMap', () => {
        expect(dbit).toHaveProperty('currentPriceMap');
    });

    test('expects to have property portfolio', () => {
        expect(dbit).toHaveProperty('portfolio');
        expect(dbit).toHaveProperty('portfolio.equity');
        expect(dbit).toHaveProperty('portfolio.balance');

    });

    test('expects to have property orderTypes', () => {
        expect(dbit).toHaveProperty('orderTypes');
        expect(dbit).toHaveProperty('orderTypes.buylimit', 'buy_limit');
        expect(dbit).toHaveProperty('orderTypes.buystopmarket', 'buy_stop_market');
        expect(dbit).toHaveProperty('orderTypes.selllimit', 'sell_limit');
        expect(dbit).toHaveProperty('orderTypes.sellstopmarket', 'sell_stop_market');
    });
})

describe(`Set Functions Test`, () => {
    let instrument = 'my_test_instrument';
    let price = 123456789;
    test(`setCurrentPriceStored(${instrument},${price}) expects currentPriceMap to have property ${instrument}`, () => {
        dbit.setCurrentPriceStored(instrument, price);
        expect(dbit.currentPriceMap.has(instrument)).toEqual(true);
        expect(dbit.currentPriceMap.get(instrument)).toEqual(price);
    });
});

describe(`Get Functions Test`, () => {

    describe(`getOrderTypes()`, () => {
        test('expects to be orderTypes', () => {
            expect(dbit.getOrderTypes()).toBe(dbit.orderTypes);
        });
        test('expects to have property buylimit=buy_limit', () => {
            expect(dbit.getOrderTypes()).toHaveProperty('buylimit', 'buy_limit');
        });
        test('expects to have property buystopmarket=buy_stop_market', () => {
            expect(dbit.getOrderTypes()).toHaveProperty('buystopmarket', 'buy_stop_market');
        });
        test('expects to have property selllimit=sell_limit', () => {
            expect(dbit.getOrderTypes()).toHaveProperty('selllimit', 'sell_limit');
        });
        test('expects to have property sellstopmarket=sell_stop_market', () => {
            expect(dbit.getOrderTypes()).toHaveProperty('sellstopmarket', 'sell_stop_market');
        });
    });
    describe(`Get Portfolio Functions`, () => {

        describe(`getPortfolioEquityBTC()`, () => {

            test('expects to be portfolio.equity', () => {
                expect(dbit.getPortfolioEquityBTC()).toBe(dbit.portfolio.equity);
            });
            test('expects to be a number', () => {
                expect(dbit.getPortfolioEquityBTC()).not.toBeNaN();

            });
        });

        describe(`getPortfolioTotalPLBTC()`, () => {
            test('expects to be portfolio.equity', () => {
                expect(dbit.getPortfolioTotalPLBTC()).toBe(dbit.portfolio.total_pl);
            });
            test('expects to be a number', () => {
                expect(dbit.getPortfolioTotalPLBTC()).not.toBeNaN();
            });
            test('expects to be portfolio.total_pl alone, with equity left out', () => {
                const local = new Deribit(mc, debug);
                local.portfolio = Object.assign({}, local.portfolio, {equity: 1.05, total_pl: 0.05});
                expect(local.getPortfolioTotalPLBTC()).toBe(0.05);
            });
        });
    });

    describe(`getAccountTotalBTC()`, () => {
        test('expects not to be NaN', () => {
            expect(dbit.getAccountTotalBTC()).not.toBeNaN();
        });

        test('returns equity without double-counting total_pl on a private/get_account_summary response', () => {
            // Recorded-shape private/get_account_summary payload:
            // equity (1.05) already includes open position P&L (balance 1.0 + 0.05).
            const local = new Deribit(mc, debug);
            local.portfolio = Object.assign({}, local.portfolio, {
                currency: 'BTC',
                balance: 1.0,
                equity: 1.05,
                total_pl: 0.05,
                futures_pl: 0.05,
                futures_session_upl: 0.05,
                futures_session_rpl: 0,
                session_upl: 0.05,
                session_rpl: 0,
                options_value: 0,
            });
            expect(local.getAccountTotalBTC()).toBeCloseTo(1.05, 10);

            // Losing open position: equity (0.92) already reflects -0.08 open P&L.
            local.portfolio = Object.assign({}, local.portfolio, {
                balance: 1.0,
                equity: 0.92,
                total_pl: -0.08,
                futures_pl: -0.08,
                futures_session_upl: -0.08,
                session_upl: -0.08,
            });
            expect(local.getAccountTotalBTC()).toBeCloseTo(0.92, 10);
            const sizing = require('../src/engine/sizing');
            const position = {size: 100, floating_profit_loss: -0.08, settlement_currency: 'BTC'};
            expect(sizing.realisedBalance(local.getAccountTotalBTC(), position, 'BTC')).toBeCloseTo(1.0, 10);
        });
    });
    describe(`getPosition()`, () => {
        test('expects to be position property', () => {
            expect(dbit.getPosition()).toBe(dbit.position);
        });
        test('expects to contain leverage,size,floating_profit_loss properties', () => {
            // size and floating_profit_loss are null (unknown) until the exchange reports the position
            let expected = {
                'leverage': expect.any(Number),
                'size': null,
                'floating_profit_loss': null
            };
            expect(dbit.getPosition()).toEqual(expect.objectContaining(expected));
        });
    });
    describe(`getInstruments()`, () => {
        test('expects to have return Map object', async () => {
            let expected = new Map();
            //expected.set('BTC-PERPETUAL', expect.any(Array));
            return expect(dbit.getInstruments()).toEqual(expect.objectContaining(expected));
        });
    });
    describe(`getCurrentPriceStored(BTC-PERPETUAL)`, () => {
        test('expects to equal any number', async () => {
            return expect(dbit.getCurrentPriceStored('BTC-PERPETUAL')).toEqual(expect.any(Number));
        });
    });

    describe(`Asynchronous Functions`, () => {

        let instrument = 'test_instrument';
        let type = 'test_type';

        describe.each([
            // Arrange
            ['test-Instrument1', 1234, 5678, '1'],
            ['test-Instrument2', 1234, 5678, '1D'],
            ['test-Instrument3', 5678, 1234, '1'],
            // TODO: A time where stop less than start ???
        ])(`getBars(%s,%i,%i,%s)`, (inst, start, stop, resolution) => {
            let orders;
            const args = `${inst},${start},${stop},${resolution},`;
            const title = `expects to call _deribitApi.get_tradingview_chart_data(${args})`;
            test(title, async () => {
                // Act
                await dbit.getBars(inst, start, stop, resolution);
                // Assert
                expect(mc.get_tradingview_chart_data).toHaveBeenCalledWith(inst, start, stop, resolution);
            });

        });

        describe(`getBars() return value`, () => {
            const args = ['test-Instrument1', 1234, 5678, '1'];

            test(`status ok returns an array of bar objects`, async () => {
                Connection.__chartDataResolveOnce({
                    result: {
                        status: 'ok',
                        ticks: [1000, 2000],
                        open: [1, 2],
                        high: [3, 4],
                        low: [0.5, 1.5],
                        close: [2, 3],
                        volume: [10, 20]
                    }
                });
                const bars = await dbit.getBars(...args);
                expect(bars).toEqual([
                    {time: 1000, open: 1, high: 3, low: 0.5, close: 2},
                    {time: 2000, open: 2, high: 4, low: 1.5, close: 3}
                ]);
            });

            test(`status ok without open/high/low uses close for them`, async () => {
                Connection.__chartDataResolveOnce({
                    result: {status: 'ok', ticks: [1000], close: [2]}
                });
                const bars = await dbit.getBars(...args);
                expect(bars).toEqual([{time: 1000, open: 2, high: 2, low: 2, close: 2}]);
            });

            test(`status no_data returns []`, async () => {
                Connection.__chartDataResolveOnce({result: {status: 'no_data'}});
                await expect(dbit.getBars(...args)).resolves.toEqual([]);
            });

            test(`a rejected promise returns []`, async () => {
                Connection.__chartDataRejectOnce(new Error('boom'));
                await expect(dbit.getBars(...args)).resolves.toEqual([]);
            });

            test(`a response with no result returns []`, async () => {
                Connection.__chartDataResolveOnce({error: {message: 'bad request'}});
                await expect(dbit.getBars(...args)).resolves.toEqual([]);
            });
        });


        describe(`Get Orders`, () => {
            let expected = {
                'jsonrpc': '2.0',
                'id': expect.any(Number),
                'result': expect.any(Array)
            };

            let orders;

            test(`getOpenOrders(${instrument}) expects call to _deribitApi.get_open_orders_by_instrument(${instrument},${type})`, () => {
                orders = dbit.getOpenOrders(instrument, type);
                expect(mc.get_open_orders_by_instrument).toHaveBeenCalledWith(instrument, type);
            });
            test(`getOpenStopOrders(${instrument}) expects call to _deribitApi.get_open_orders_by_instrument(${instrument},stop_all)`, () => {
                orders = dbit.getOpenStopOrders(instrument);
                expect(mc.get_open_orders_by_instrument).toHaveBeenCalledWith(instrument, 'stop_all');
            });
        });
        describe(`getInitialPosition(${instrument})`, () => {
            test(`expects call to _deribitAPI.getPosition(${instrument})`, () => {
                dbit.getInitialPosition(instrument);
                expect(mc.getPosition).toHaveBeenCalledWith(instrument);
            });
        });
        describe(`getCurrentPriceLive(${instrument})`, () => {
            test(`expects call to _deribitApi.get_ticker(${instrument})`, () => {
                let cpl = dbit.getCurrentPriceLive(instrument);
                expect(mc.get_ticker).toHaveBeenCalledWith(instrument);
            });
        });
    });
});

describe(`Retrieve Function Test`, () => {
});


describe(`Action Function Test`, () => {

    //setupPositionSubscriptions
    const instrument = 'test_instrument';
    const channel1 = 'user.changes.' + instrument + '.100ms';
    const channel2 = 'ticker.' + instrument + '.100ms';
    describe(`setupPositionSubscriptions(${instrument})`, () => {


        test(`expects call to _deribitApi.getPosition(${instrument})`, async () => {
            expect.assertions(1);
            await dbit.setupPositionSubscriptions(instrument);
            expect(mc.getPosition).toHaveBeenCalledWith(instrument);

            //expect(mc.getPosition).toHaveBeenNthCalledWith(1, instrument);

        });

        test(`expects _deribitApi.subscribe is mock function`, () => {
            expect.assertions(1);
            expect(jest.isMockFunction(mc.subscribe)).toBe(true);
        });

        test(`expects call to _deribitApi.subscribe('private',${channel1})`, async () => {
            expect.assertions(1);
            await dbit.setupPositionSubscriptions(instrument);
            expect(mc.subscribe).toHaveBeenCalledWith('private', channel1);

            //expect(mc.subscribe).toHaveBeenNthCalledWith(2, 'private', channel1);

        });
        test(`expects call to _deribitApi.subscribe('private',${channel2})`, () => {
            expect.assertions(1);
            // Issue #305: a ticker subscribed without an error is not subscribed again, so use a new connector
            return new Deribit(mc, debug).setupPositionSubscriptions(instrument).then(() => {
                expect(mc.subscribe).toHaveBeenCalledWith('private', channel2);
            });
            //expect(mc.subscribe).toHaveBeenNthCalledWith(3, 'private', channel2);

        });
    });


});






describe('instrument specs for sizing (T18)', () => {
    // Fields as Deribit public/get_instruments lists them for BTC-PERPETUAL
    const ENTRY = {
        instrument_name: 'BTC-PERPETUAL', instrument_type: 'reversed', tick_size: 0.5, contract_size: 10,
        taker_commission: 0.0005, settlement_currency: 'btc', min_trade_amount: 10
    };

    test('specFromInstrument maps an inverse contract', () => {
        expect(Deribit.specFromInstrument(ENTRY)).toEqual({
            name: 'BTC-PERPETUAL', inverse: true, tickSize: 0.5, contractSize: 10, settlementCurrency: 'BTC',
            takerFee: 0.0005, minSize: 10
        });
    });

    test('a linear contract is not inverse, and a missing minimum falls back to the contract size', () => {
        const spec = Deribit.specFromInstrument(Object.assign({}, ENTRY, {
            instrument_type: 'linear', min_trade_amount: undefined, contract_size: 1}));
        expect(spec).toMatchObject({inverse: false, minSize: 1});
    });

    test.each([
        ['no entry', undefined],
        ['no tick size', Object.assign({}, ENTRY, {tick_size: undefined})],
        ['zero contract size', Object.assign({}, ENTRY, {contract_size: 0})],
        ['negative fee', Object.assign({}, ENTRY, {taker_commission: -1})],
        ['no settlement currency', Object.assign({}, ENTRY, {settlement_currency: ''})]
    ])('%s gives no spec, so no trade is sized from it', (name, entry) => {
        expect(Deribit.specFromInstrument(entry)).toBeNull();
    });

    test('retrieveAPIInstruments keeps the spec of each instrument and getInstrumentSpec returns it', async () => {
        const api = new Connection();
        api.get_instruments = jest.fn(() => Promise.resolve({result: [ENTRY, {instrument_name: 'BAD'}]}));
        api.get_book_summary_by_instrument = jest.fn(() => Promise.resolve({result: [{volume: 1}]}));
        const d = new Deribit(api, false);
        expect(d.getInstrumentSpec('BTC-PERPETUAL')).toBeUndefined();
        await d.retrieveAPIInstruments();
        expect(d.getInstrumentSpec('BTC-PERPETUAL')).toMatchObject({inverse: true, tickSize: 0.5});
        expect(d.getInstrumentSpec('BAD')).toBeUndefined();
    });
});

describe('editStopOrder reports whether the exchange took the edit (issue #151)', () => {
    let api, d, logSpy;

    beforeEach(() => {
        api = new Connection();
        d = new Deribit(api, false);
        logSpy = jest.spyOn(d, 'log');
    });

    test('a rejected request resolves false and the log names the stop edit', async () => {
        api.editOrder = jest.fn(() => Promise.reject(new Error('connection lost')));
        await expect(d.editStopOrder('ord-1', 30, 10000)).resolves.toBe(false);
        expect(api.editOrder).toHaveBeenCalledWith('ord-1', 30, false, 10000);
        expect(logSpy.mock.calls[0][0]).toMatch(/Could Not Edit Stop Order: ord-1/);
    });

    test('an error response that the client resolves counts as a failure', async () => {
        api.editOrder = jest.fn(() => Promise.resolve({error: {code: 10010, message: 'already_closed'}}));
        await expect(d.editStopOrder('ord-1', 30, 10000)).resolves.toBe(false);
        expect(logSpy.mock.calls[0][0]).toMatch(/Could Not Edit Stop Order: ord-1/);
    });

    test('an accepted edit resolves true', async () => {
        api.editOrder = jest.fn(() => Promise.resolve({result: {order: {order_id: 'ord-1'}}}));
        await expect(d.editStopOrder('ord-1', 30, 10000)).resolves.toBe(true);
        expect(logSpy).not.toHaveBeenCalled();
    });

    test('a failure keeps the exchange error for the caller (issue #252); an accepted edit clears it', async () => {
        expect(d.lastStopEditError).toBeNull();
        api.editOrder = jest.fn(() => Promise.resolve({error: {code: 10028, message: 'too_many_requests'}}));
        await expect(d.editStopOrder('ord-1', 30, 10000)).resolves.toBe(false);
        expect(d.lastStopEditError).toEqual({orderId: 'ord-1', code: 10028, message: 'too_many_requests'});
        api.editOrder = jest.fn(() => Promise.reject(new Error('connection lost')));
        await expect(d.editStopOrder('ord-2', 30, 10000)).resolves.toBe(false);
        expect(d.lastStopEditError).toEqual({orderId: 'ord-2', code: null, message: 'connection lost'});
        api.editOrder = jest.fn(() => Promise.reject({code: 13009, message: 'unauthorized'}));
        await expect(d.editStopOrder('ord-3', 30, 10000)).resolves.toBe(false);
        expect(d.lastStopEditError).toEqual({orderId: 'ord-3', code: 13009, message: 'unauthorized'});
        api.editOrder = jest.fn(() => Promise.reject('timeout'));
        await expect(d.editStopOrder('ord-4', 30, 10000)).resolves.toBe(false);
        expect(d.lastStopEditError).toEqual({orderId: 'ord-4', code: null, message: 'timeout'});
        api.editOrder = jest.fn(() => Promise.resolve({error: {code: 10001}}));
        await expect(d.editStopOrder('ord-4', 30, 10000)).resolves.toBe(false);
        expect(d.lastStopEditError).toEqual({orderId: 'ord-4', code: 10001, message: '{"code":10001}'});
        api.editOrder = jest.fn(() => Promise.reject(null));
        await expect(d.editStopOrder('ord-4', 30, 10000)).resolves.toBe(false);
        expect(d.lastStopEditError).toEqual({orderId: 'ord-4', code: null, message: 'null'});
        api.editOrder = jest.fn(() => Promise.resolve({result: {}}));
        await expect(d.editStopOrder('ord-4', 30, 10000)).resolves.toBe(true);
        expect(d.lastStopEditError).toBeNull();
    });
});

describe('placeOrder rejects an order type it does not know (issue #156)', () => {
    let api, d;

    beforeEach(() => {
        api = new Connection();
        api.WSdomain = 'test.deribit.com';
        api.buy = jest.fn(() => Promise.resolve({result: {}}));
        api.sell = jest.fn(() => Promise.resolve({result: {}}));
        d = new Deribit(api, false);
    });

    test.each(['buy_stop_limit', 'sell_take_profit', undefined])('%s rejects, names the type and sends nothing',
        async (orderType) => {
            await expect(d.placeOrder('BTC-PERPETUAL', orderType, 100, 99, 'x|entry', false))
                .rejects.toThrow(`unsupported order type ${orderType}`);
            expect(api.buy).not.toHaveBeenCalled();
            expect(api.sell).not.toHaveBeenCalled();
        });

    test('a known type still reaches the exchange', async () => {
        await expect(d.placeOrder('BTC-PERPETUAL', 'buy_limit', 100, 99, 'x|entry', false)).resolves.toBeUndefined();
        expect(api.buy).toHaveBeenCalledTimes(1);
    });

    test('a type the switch does not handle throws and sends nothing (issue #258)', async () => {
        d.orderTypes.extra = 'buy_extra';
        await expect(d.placeOrder('BTC-PERPETUAL', 'buy_extra', 100, 99, 'x|entry', false))
            .rejects.toThrow('Deribit: unsupported order type buy_extra');
        expect(api.buy).not.toHaveBeenCalled();
        expect(api.sell).not.toHaveBeenCalled();
    });
});

describe('getAccountTotal(currency) for coins other than BTC (issue #154)', () => {
    let api, handlers, summaries, errorSpy;

    // Recorded-shape private/get_account_summary results; equity already includes the open P&L
    const summary = (currency, equity) => ({currency: currency, balance: equity - 0.5, equity: equity, total_pl: 0.5});

    function connector(currencies) {
        const options = currencies ? {accountCurrencies: currencies} : {};
        return new Deribit(api, false, options);
    }

    beforeEach(() => {
        handlers = {};
        summaries = {BTC: summary('BTC', 2), ETH: summary('ETH', 30), USDC: summary('USDC', 5000)};
        api = new Connection();
        api.connect = jest.fn(() => Promise.resolve());
        api.disable_cancel_on_disconnect = jest.fn(() => Promise.resolve());
        api.get_instruments = jest.fn(() => Promise.resolve({result: []}));
        api.get_account_summary = jest.fn((currency) => Promise.resolve({result: summaries[currency]}));
        api.subscribe = jest.fn((scope, channel) => Promise.resolve({result: [channel]}));
        api.on = jest.fn((channel, callback) => {
            handlers[channel] = callback;
        });
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        errorSpy.mockRestore();
    });

    test('after init, ETH and USDC report their own equity from their account summary', async () => {
        const d = connector(['ETH', 'USDC']);
        await d.init();
        expect(api.get_account_summary).toHaveBeenCalledWith('ETH', true);
        expect(api.get_account_summary).toHaveBeenCalledWith('USDC', true);
        expect(d.getAccountTotal('ETH')).toBe(30);
        expect(d.getAccountTotal('USDC')).toBe(5000);
        expect(d.getAccountTotalBTC()).toBe(2);
    });

    test('the total is the equity alone, as for BTC: total_pl is not added on top', async () => {
        summaries.ETH = {currency: 'ETH', equity: 30, total_pl: 4};
        summaries.BTC = {currency: 'BTC', equity: 2, total_pl: 0.25};
        const d = connector(['ETH']);
        await d.init();
        expect(d.getAccountTotal('ETH')).toBe(30);
        expect(d.getAccountTotal('BTC')).toBe(2);
        handlers['user.portfolio.eth']({currency: 'ETH', equity: 32, total_pl: 6});
        expect(d.getAccountTotal('ETH')).toBe(32);
    });

    test('a currency that was never fetched is NaN, never 0', async () => {
        const d = connector(['ETH']);
        expect(d.getAccountTotal('ETH')).toBeNaN();
        await d.init();
        expect(d.getAccountTotal('SOL')).toBeNaN();
        expect(d.getAccountTotal('USDC')).toBeNaN();
        expect(d.getAccountTotal(undefined)).toBeNaN();
    });

    test('a summary without a result, or a non-finite equity, leaves the currency NaN', async () => {
        summaries.ETH = undefined;
        summaries.USDC = {currency: 'USDC', equity: null};
        const d = connector(['ETH', 'USDC']);
        await d.init();
        expect(d.getAccountTotal('ETH')).toBeNaN();
        expect(d.getAccountTotal('USDC')).toBeNaN();
    });

    test('getAccountTotal(\'BTC\') is getAccountTotalBTC(), before and after init', async () => {
        const d = connector(['ETH']);
        expect(d.getAccountTotal('BTC')).toBe(d.getAccountTotalBTC());
        await d.init();
        expect(d.getAccountTotal('BTC')).toBe(2);
        expect(d.getAccountTotal('BTC')).toBe(d.getAccountTotalBTC());
        handlers['user.portfolio.btc'](summary('BTC', 2.5));
        expect(d.getAccountTotal('BTC')).toBe(2.5);
        expect(d.getAccountTotal('BTC')).toBe(d.getAccountTotalBTC());
    });

    test('each currency keeps its own portfolio from its own channel', async () => {
        const d = connector(['ETH', 'USDC']);
        await d.init();
        expect(api.subscribe).toHaveBeenCalledWith('private', 'user.portfolio.eth');
        expect(api.subscribe).toHaveBeenCalledWith('private', 'user.portfolio.usdc');
        handlers['user.portfolio.eth'](summary('ETH', 31));
        expect(d.getAccountTotal('ETH')).toBe(31);
        expect(d.getAccountTotal('USDC')).toBe(5000);
        expect(d.getAccountTotalBTC()).toBe(2);
        handlers['user.portfolio.eth']({currency: 'ETH', equity: undefined});
        expect(d.getAccountTotal('ETH')).toBeNaN();
    });

    test('without extra currencies the BTC path makes the same calls as before', async () => {
        const d = connector();
        await d.init();
        expect(api.get_account_summary.mock.calls).toEqual([['BTC', true]]);
        expect(api.subscribe.mock.calls).toEqual([['private', 'user.portfolio.btc']]);
    });

    test('the BTC summary and subscription finish before any other currency is asked for', async () => {
        const d = connector(['ETH']);
        await d.init();
        const btcSubscribe = api.subscribe.mock.calls.findIndex((c) => c[1] === 'user.portfolio.btc');
        const ethSummary = api.get_account_summary.mock.calls.findIndex((c) => c[0] === 'ETH');
        expect(api.subscribe.mock.invocationCallOrder[btcSubscribe])
            .toBeLessThan(api.get_account_summary.mock.invocationCallOrder[ethSummary]);
    });

    test('a failed subscription is alerted and leaves only that currency NaN', async () => {
        api.subscribe = jest.fn((scope, channel) => (channel === 'user.portfolio.eth' ?
            Promise.reject(new Error('subscribe refused')) : Promise.resolve({result: [channel]})));
        const d = connector(['ETH', 'USDC']);
        await expect(d.init()).resolves.toBeUndefined();
        expect(d.getAccountTotal('ETH')).toBeNaN();
        expect(d.getAccountTotal('USDC')).toBe(5000);
        expect(d.getAccountTotalBTC()).toBe(2);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0][0]).toMatch(/user\.portfolio\.eth.*ETH account total is unknown/);
    });

    test('a failed summary is alerted, does not stop init, and the channel can still fill it', async () => {
        api.get_account_summary = jest.fn((currency) => (currency === 'ETH' ?
            Promise.reject(new Error('timeout')) : Promise.resolve({result: summaries[currency]})));
        const d = connector(['ETH']);
        await expect(d.init()).resolves.toBeUndefined();
        expect(d.getAccountTotal('ETH')).toBeNaN();
        expect(d.getAccountTotalBTC()).toBe(2);
        expect(errorSpy.mock.calls[0][0]).toMatch(/ETH account summary/);
        handlers['user.portfolio.eth'](summary('ETH', 29));
        expect(d.getAccountTotal('ETH')).toBe(29);
    });

    test('a summary resolved as an exchange error is alerted and leaves the currency NaN', async () => {
        api.get_account_summary = jest.fn((currency) => Promise.resolve(currency === 'ETH' ?
            {error: {code: 13009, message: 'unauthorized'}} : {result: summaries[currency]}));
        const d = connector(['ETH']);
        await d.init();
        expect(d.getAccountTotal('ETH')).toBeNaN();
        expect(d.getAccountTotalBTC()).toBe(2);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0][0]).toMatch(/ETH account summary.*ETH account total is unknown.*unauthorized/);
    });

    test('a summary without a finite equity is alerted', async () => {
        summaries.ETH = {currency: 'ETH', equity: null};
        const d = connector(['ETH']);
        await d.init();
        expect(d.getAccountTotal('ETH')).toBeNaN();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0][0]).toMatch(/ETH account summary/);
    });

    test.each([
        ['an exchange error', {error: {code: 11050, message: 'bad_request'}}],
        ['a reply that does not list the channel', {result: []}],
    ])('a subscription resolved as %s is alerted and clears the currency, handler still registered (#317)',
        async (label, reply) => {
            api.subscribe = jest.fn((scope, channel) => Promise.resolve(channel === 'user.portfolio.eth' ? reply :
                {result: [channel]}));
            const d = connector(['ETH', 'USDC']);
            await d.init();
            expect(d.getAccountTotal('ETH')).toBeNaN();
            expect(d.getAccountTotal('USDC')).toBe(5000);
            expect(d.getAccountTotalBTC()).toBe(2);
            // Issue #317: the handler is registered whatever the subscribe result
            expect(handlers['user.portfolio.eth']).toBeDefined();
            expect(handlers['user.portfolio.usdc']).toBeDefined();
            expect(errorSpy).toHaveBeenCalledTimes(1);
            expect(errorSpy.mock.calls[0][0]).toMatch(/user\.portfolio\.eth.*ETH account total is unknown/);
        });

    test('currency names are matched without regard to case', async () => {
        const d = connector(['eth']);
        await d.init();
        expect(api.get_account_summary).toHaveBeenCalledWith('ETH', true);
        expect(d.getAccountTotal('eth')).toBe(30);
        expect(d.getAccountTotal('ETH')).toBe(30);
    });
});
