const {ordersTable} = require('../scripts/eval/cost-fixtures-calc');

test('escapes every pipe in a cost fixture order label', () => {
    const orders = [{afterBar: 0, orderType: 'buy_limit', amount: 10, price: 100,
        label: 'entry | bracket || reduce-only', reduceOnly: false}];

    const row = '| 0 | `buy_limit` | 10 | 100 | `entry \\| bracket \\|\\| reduce-only` | no |';
    expect(ordersTable({orders})).toContain(row);
});

test('escapes a backslash as well as a pipe in a cost fixture order label', () => {
    const orders = [{afterBar: 0, orderType: 'buy_limit', amount: 10, price: 100,
        label: 'a\\b|c', reduceOnly: false}];

    const row = '| 0 | `buy_limit` | 10 | 100 | `a\\\\b\\|c` | no |';
    expect(ordersTable({orders})).toContain(row);
});
