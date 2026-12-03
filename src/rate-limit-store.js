// An express-rate-limit store with a fixed window and no background timer.
function createRateLimitStore(now = Date.now) {
    const hits = new Map();
    let windowMs;
    let resetAt = 0;

    return {
        localKeys: true,
        init(options) {
            windowMs = options.windowMs;
        },
        increment(key) {
            const time = now();
            if (time >= resetAt) {
                hits.clear();
                resetAt = time + windowMs;
            }

            const totalHits = (hits.get(key) || 0) + 1;
            hits.set(key, totalHits);
            return {totalHits, resetTime: new Date(resetAt)};
        },
        decrement(key) {
            const totalHits = hits.get(key) || 0;
            if (totalHits > 0) hits.set(key, totalHits - 1);
        },
        resetKey(key) {
            hits.delete(key);
        }
    };
}

module.exports = createRateLimitStore;
