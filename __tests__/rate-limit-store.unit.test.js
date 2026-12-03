const createRateLimitStore = require('../src/rate-limit-store');

test('counts separately per client and clears expired hits at the window boundary', () => {
    let now = 1000;
    const store = createRateLimitStore(() => now);
    store.init({windowMs: 60_000});

    expect(store.increment('client-a')).toEqual({totalHits: 1, resetTime: new Date(61_000)});
    expect(store.increment('client-b').totalHits).toBe(1);
    now = 60_999;
    expect(store.increment('client-a').totalHits).toBe(2);
    now = 61_000;
    expect(store.increment('client-a')).toEqual({totalHits: 1, resetTime: new Date(121_000)});
    expect(store.increment('client-b').totalHits).toBe(1);
});

test('supports decrementing and resetting the count for a client', () => {
    const store = createRateLimitStore();
    store.init({windowMs: 60_000});

    store.decrement('client-a');
    expect(store.increment('client-a').totalHits).toBe(1);
    store.decrement('client-a');
    expect(store.increment('client-a').totalHits).toBe(1);
    store.resetKey('client-a');
    expect(store.increment('client-a').totalHits).toBe(1);
});
