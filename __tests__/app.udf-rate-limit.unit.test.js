const http = require('http');

// Loads src/app.js in Deribit mode with the exchange layer stubbed, so no test reaches the network. The /udf app is a
// stub that counts calls, standing in for the exchange-backed datafeed.
function loadApp(trustProxyHops) {
    let app;
    const udfCalls = {count: 0};
    jest.isolateModules(() => {
        jest.doMock('../config', () => ({trust_proxy_hops: trustProxyHops}));
        jest.doMock('deribit-v2-ws-gitchrisqueen', () => jest.fn());
        jest.doMock('morgan', () => () => (req, res, next) => next());
        jest.doMock('../src/udf/deribit/index', () => {
            const udfapp = require('express')();
            udfapp.get('/history', (req, res) => {
                udfCalls.count += 1;
                res.send({s: 'ok'});
            });
            return {udfapp, udf: {}};
        });
        // The app under test gets its own copy of express inside isolateModules, so spy on that copy
        const listen = jest.spyOn(require('express').application, 'listen').mockImplementation(() => {});
        const argv = jest.replaceProperty(process, 'argv', [...process.argv.slice(0, 2), 'deribit']);
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            require('../src/app');
            app = listen.mock.contexts[0];
        } finally {
            log.mockRestore();
            error.mockRestore();
            argv.restore();
            listen.mockRestore();
        }
    });
    return {app, udfCalls};
}

let server;

async function start(app) {
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}

function get(path, headers = {}) {
    return new Promise((resolve, reject) => {
        http.request({host: '127.0.0.1', port: server.address().port, path, headers}, res => {
            res.resume();
            res.on('end', () => resolve(res));
            res.on('error', reject);
        }).on('error', reject).end();
    });
}

afterEach(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    server = undefined;
    jest.resetModules();
});

test('a /udf request under the limit passes and one past it gets 429 before the datafeed runs', async () => {
    const {app, udfCalls} = loadApp(undefined);
    await start(app);
    for (let i = 0; i < 120; i++) {
        expect((await get('/udf/history')).statusCode).toBe(200);
    }
    const blocked = await get('/udf/history');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(udfCalls.count).toBe(120);
});

test('the /udf limit is separate from the chart page limit', async () => {
    const {app} = loadApp(undefined);
    await start(app);
    for (let i = 0; i < 121; i++) await get('/udf/history');
    expect((await get('/')).statusCode).toBe(200);
});

test('trust proxy is false when TRUST_PROXY_HOPS is unset or empty', () => {
    expect(loadApp(undefined).app.get('trust proxy')).toBe(false);
    expect(loadApp('').app.get('trust proxy')).toBe(false);
});

test('trust proxy is the number of hops when TRUST_PROXY_HOPS is set', () => {
    expect(loadApp('1').app.get('trust proxy')).toBe(1);
    expect(loadApp('0').app.get('trust proxy')).toBe(0);
});

test.each(['true', 'abc', '-1', '1.5', '1e3', '99999999999999999999'])('start is refused for hops=%s', value => {
    expect(() => loadApp(value)).toThrow(/TRUST_PROXY_HOPS must be a non-negative integer/);
});

test('without trusted proxies a spoofed X-Forwarded-For does not give a client a fresh bucket', async () => {
    // express-rate-limit logs a validation error for the header when no proxy is trusted; keep the output clean
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
        const {app, udfCalls} = loadApp(undefined);
        await start(app);
        for (let i = 0; i < 120; i++) await get('/udf/history', {'X-Forwarded-For': `203.0.113.${i % 250}`});
        const blocked = await get('/udf/history', {'X-Forwarded-For': '198.51.100.7'});
        expect(blocked.statusCode).toBe(429);
        expect(udfCalls.count).toBe(120);
    } finally {
        error.mockRestore();
    }
});

test('with one trusted hop the limiter keys on the address the proxy appended', async () => {
    const {app} = loadApp('1');
    await start(app);
    for (let i = 0; i < 120; i++) await get('/udf/history', {'X-Forwarded-For': '198.51.100.1'});
    expect((await get('/udf/history', {'X-Forwarded-For': '198.51.100.1'})).statusCode).toBe(429);
    expect((await get('/udf/history', {'X-Forwarded-For': '198.51.100.2'})).statusCode).toBe(200);
});
