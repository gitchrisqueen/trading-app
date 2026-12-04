// Reads TRUST_PROXY_HOPS: the number of reverse proxies in front of the app, for Express's `trust proxy` setting.
// Unset or empty means no proxy is trusted (false). Anything but a non-negative integer is refused, because a value
// such as `true` would let any client choose the address that the rate limiters key on, through X-Forwarded-For.
function parseTrustProxyHops(value) {
    if (value === undefined || value === null || String(value).trim() === '') return false;
    const text = String(value).trim();
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
        throw new Error(`TRUST_PROXY_HOPS must be a non-negative integer number of proxy hops, got "${text}"`);
    }
    return Number(text);
}

module.exports = parseTrustProxyHops;
