/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */
const utils = require('./utils');
const DBV2WS = require('deribit-v2-ws-gitchrisqueen');
const Deribit = require('./deribit.js');
const TradingLogic = require('./tradinglogic.js');

// Add a parameter to determine the logic to start
const logicType = process.argv[2] || process.env.LOGIC_TYPE || 'none';

// Environment Variables
const {deribit_api_url, deribit_api_key, deribit_api_secret, port, host, risk_state_file, kill_switch_file,
    trust_proxy_hops} = require('../config');
const liveGate = require('./engine/livegate');
const riskLimits = require('./engine/risklimits');

const debug = true;

function startDeribitLogic(app) {
    // UDF Directory
    const {udfapp, udf} = require('./udf/deribit/index');
    app.use('/udf', udfLimiter, udfapp);


    if (deribit_api_url && deribit_api_key && deribit_api_secret) {
        // Live gate and risk state file (T24, docs/risk-limits.md): checked before any connection. The message
        // names the host only, never a key or secret. A refusal exits non-zero.
        const startup = liveGate.startupRefusal({apiUrl: deribit_api_url, riskStateFile: risk_state_file,
            killSwitchFile: kill_switch_file, assertStatePath: riskLimits.assertStatePath});
        console.error(`[App.js] ${startup.gate.message}`);
        if (startup.refusal) {
            console.error(`[App.js] Cannot start trading: ${startup.refusal}`);
            process.exit(1);
            return;
        }
        console.error(`[App.js] Risk state file: ${risk_state_file}`);
        console.error(`[App.js] ${liveGate.killSwitchStatus(kill_switch_file)}`);
        utils.log('App.js', 'Connecting to API', false, '#800080', 23);
        let dbvws = new DBV2WS({
            key: deribit_api_key,
            secret: deribit_api_secret,
            // The host the gate decided on (T24), not the raw setting, so the gate and the connection read one string
            domain: startup.gate.host,
            debug: debug
        });
        let deribitApi = new Deribit(dbvws, debug);
        // A start-up refusal (unknown income level, a preset whose bars cannot be supplied, an instrument the exchange
        // does not list) prints its message and ends the process with exit code 1, instead of an unhandled rejection
        const refuseStart = (error) => {
            utils.log(`Cannot start trading: ${error && error.message ? error.message : error}`);
            process.exit(1);
        };
        let tradingLogic;
        try {
            // Risk limits (T24): the halt, the high-water mark and the day's start equity persist in the state file
            tradingLogic = new TradingLogic(deribitApi, debug, {riskStateFile: risk_state_file,
                killSwitchFile: kill_switch_file || null});
            // Remove the state file's lock on every stop, so the next start does not find it held
            riskLimits.releaseOnExit(tradingLogic.riskLimits.store);
        } catch (error) {
            refuseStart(error);
            return;
        }
        let incomeLevel = (process.env.INCOMELEVEL) ? process.env.INCOMELEVEL : tradingLogic.getIncomeLevels().daily;
        try {
            tradingLogic.setIncomeLevel(incomeLevel);
        } catch (error) {
            refuseStart(error);
        }

        // Start TradingLogic
        (async () => {
            utils.log(`Starting ${tradingLogic.getIncomeLevel()} Trading`);
            //await tradingLogic.init();
            return tradingLogic.init();
        })().catch(refuseStart);


// TODO: Return Queued orders as json for tradingview chart to draw
// TODO: Return orders a json for tradingview chart to draw
// TODO: Return position for tradingview chart to draw
// TODO: Return zones as json to be charted (including fresh zones)

    } else {
        // Names what is missing, never the values (T24: a set secret was printed here before)
        const missing = [['DERIBIT_API_URL', deribit_api_url], ['DERIBIT_API_KEY', deribit_api_key],
            ['DERIBIT_API_SECRET', deribit_api_secret]].filter(([, value]) => !value).map(([name]) => name);
        utils.log(`Cannot connect to Deribit. Missing: ${missing.join(', ')}`);
        //process.exit(1);
    }
}


const express = require('express');
const {rateLimit} = require('express-rate-limit');
const createRateLimitStore = require('./rate-limit-store');
const parseTrustProxyHops = require('./trust-proxy');
const app = express();

// Number of proxy hops that set X-Forwarded-For (TRUST_PROXY_HOPS). Without it Express trusts no proxy, so req.ip is
// the socket address and a client cannot pick its own rate-limit key. Never `true`; a bad value stops the start.
app.set('trust proxy', parseTrustProxyHops(trust_proxy_hops));

const cors = require('cors');
app.use(cors());

const morgan = require('morgan');
app.use(morgan('tiny'));

const fs = require('fs');
const path = require('path');
const marked = require('marked');

// Common
const query = require('./query');

function handlePromise(res, next, promise) {
    promise.then(result => {
        res.send(result);
    }).catch(err => {
        next(err);
    })
}

// A chart load can fetch many assets. Keep their budget separate from the strategy page.
const chartPageLimiter = rateLimit({windowMs: 60_000, limit: 120, store: createRateLimitStore()});
const chartAssetLimiter = rateLimit({windowMs: 60_000, limit: 1200, store: createRateLimitStore()});

// /udf/history and /udf/search call the exchange, so this limit also guards its API quota. Budget per client IP:
// the datafeed's data pulse (src/tradingview/datafeeds/udf/lib/udf-compatible-datafeed.js, default 10 s, one
// in-flight round at a time) sends one /udf/history request per subscribed series per tick, so 60 / 10 = 6 per minute
// per series. A chart load adds about 10 requests (config, symbols, 3 to 5 history, a few search). One chart with 4
// series is 6 * 4 + 10 = 34 per minute, and 120 per minute (2 per second) leaves about 3.5 times that for scrolling
// back through history and for several tabs behind one address.
const udfLimiter = rateLimit({windowMs: 60_000, limit: 120, store: createRateLimitStore()});

// Endpoints
app.all('/', chartPageLimiter, (req, res) => {
    //res.set('Content-Type', 'text/plain').send('Welcome to the Trading App.');
    // Return the TradingStragegyDoc.md as html
    const readmePath = path.join(__dirname, '../wiki//TradingStrategyDoc.md');
    fs.readFile(readmePath, 'utf8', (err, data) => {
        if (err) {
            res.status(500).send('Error reading TradingStrategyDoc.md file');
            return;
        }
        const htmlContent = marked.parse(data);

        const fullHtml = `
          <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>README</title>
            <style>
              body {
                font-family: Arial, sans-serif;
                line-height: 1.6;
                padding: 20px;
                max-width: 800px;
                margin: 0 auto;
              }
              pre {
                background-color: #f4f4f4;
                padding: 10px;
                border-radius: 5px;
              }
            </style>
          </head>
          <body>
            ${htmlContent}
          </body>
          </html>
        `;

        // Send the HTML response
        res.setHeader('Content-Type', 'text/html');
        res.send(fullHtml);
    });
})

// Wiki Images endpoint to serve all the images in the wiki
app.use('/images', chartAssetLimiter, express.static(path.join(__dirname, '../wiki/images')));

// Tradingview Directory
app.use('/tradingview', chartAssetLimiter, express.static(__dirname + '/tradingview'));
app.use('/src', chartAssetLimiter, express.static(__dirname));

// Start desired Logic and set UDF paths - Use params sent to app.js to determine which logic to start
if (logicType === 'deribit') {
    startDeribitLogic(app);
} else if (logicType === 'none') {
    console.log('Not starting any trading logic');
} else {
    console.error('Invalid logic type specified. Use "deribit" or "none".');
}

// Handle errors
app.use((err, req, res, next) => {
    if (err instanceof query.Error) {
        return res.status(err.status).send({
            s: 'error',
            errmsg: err.message
        })
    }

    console.error('Error: Not Found');
    console.error('Details:', {
        status: err.status,
        message: err.message,
        url: err.response.req.url
    });

    res.status(500).send({
        s: 'error',
        errmsg: 'Internal Error: ' + err.message
    })
})

// Listen
const HOST = host || '0.0.0.0';
const PORT = port || 80;
app.listen(PORT, () => {
    console.log(`Running on http://${HOST}:${PORT}`);
    console.log(`TradingView Chart - http://${HOST}:${PORT}/tradingview`);
    console.log(`UDF Config - http://${HOST}:${PORT}/udf/config`);
    console.log(`UDF Time - http://${HOST}:${PORT}/udf/time`);
    console.log(`UDF Symbol Info - http://${HOST}:${PORT}/udf/symbol_info`);
    console.log(`UDF Symbols - http://${HOST}:${PORT}/udf/symbols?symbol=/NGU20:XCME`);
    console.log(`UDF Search - http://${HOST}:${PORT}/udf/search?type=FUTURE&exchange=XCME&query=ES&limit=100`);
    console.log(`UDF History - http://${HOST}:${PORT}/udf/history?symbol=/NGU20&resolution=1D&from=1403265600000&to=1403294400000`);

})
