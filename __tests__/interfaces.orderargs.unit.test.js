/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const {validateOrderArgs, takesPrice} = require('../src/interfaces/orderargs');

describe('takesPrice', () => {
    test.each([['buy_limit', true], ['sell_limit', true], ['buy_stop_market', true], ['sell_stop_market', true],
        ['buy_market', false], ['sell_market', false]])('%s -> %s', (type, expected) => {
        expect(takesPrice(type)).toBe(expected);
    });
});

describe('validateOrderArgs (issue #258)', () => {
    test('accepts a well-formed order, numbers or numeric strings', () => {
        expect(() => validateOrderArgs('B', 'buy_limit', 100, 99.5, 'u|entry')).not.toThrow();
        expect(() => validateOrderArgs('B', 'sell_stop_market', '100', '99', 'u|stop')).not.toThrow();
    });

    test('a market order needs no price', () => {
        expect(() => validateOrderArgs('B', 'buy_market', 100, undefined, 'u|entry')).not.toThrow();
        expect(() => validateOrderArgs('B', 'sell_market', 100, NaN, 'u|entry')).not.toThrow();
    });

    test.each([undefined, null, '', '   ', 5, {}])('label %p is rejected', (label) => {
        expect(() => validateOrderArgs('B', 'buy_limit', 100, 99, label)).toThrow('B: missing order label');
    });

    test.each([NaN, 0, -1, Infinity, undefined, null, 'abc', ''])('size %p is rejected', (size) => {
        expect(() => validateOrderArgs('B', 'buy_limit', size, 99, 'u|entry'))
            .toThrow(`B: invalid order size ${size}: must be a finite number above 0`);
    });

    test.each([NaN, 0, -1, Infinity, undefined, null, 'abc'])('price %p is rejected for a limit order', (price) => {
        expect(() => validateOrderArgs('B', 'buy_limit', 100, price, 'u|entry'))
            .toThrow(`B: invalid order price ${price} for buy_limit: must be a finite number above 0`);
    });

    test('the label is checked before the size, the size before the price', () => {
        expect(() => validateOrderArgs('B', 'buy_limit', NaN, NaN, '')).toThrow('missing order label');
        expect(() => validateOrderArgs('B', 'buy_limit', NaN, NaN, 'u|e')).toThrow('invalid order size');
    });
});
