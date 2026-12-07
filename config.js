/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
// TODO: Remove this in production (below)
const dotenv = require('dotenv');
try {
    const result = dotenv.config();
    if (result.error) {
        console.error(result.error)
        // TODO: fix this
        //throw result.error;
    }
    const {parsed: envs} = result;
    console.log("Environment Variables:", envs);
}catch (e) {
     console.error(e)
}
// TODO: Remove this in production (above)
*/

module.exports = {
    deribit_api_url: process.env.DERIBIT_API_URL,
    deribit_api_key: process.env.DERIBIT_API_KEY,
    deribit_api_secret: process.env.DERIBIT_API_SECRET,
    port: process.env.PORT,
    host: process.env.HOST,
    // Reverse proxies in front of the app (raw text; src/trust-proxy.js validates it at start-up). Unset trusts none.
    trust_proxy_hops: process.env.TRUST_PROXY_HOPS,
    // Risk limits (T24, docs/risk-limits.md): the risk state file (absolute, outside the repository; required for a
    // live run) and an optional kill-switch file. The live gate reads ALLOW_LIVE_TRADING and LIVE_TRADING_HOST
    // itself (src/engine/livegate.js); nothing here sets them.
    risk_state_file: process.env.RISK_STATE_FILE,
    kill_switch_file: process.env.TRADING_KILL_SWITCH_FILE
    // The order-event log (issue #313, docs/order-log.md): src/orderlog.js reads ORDER_LOG_FILE and
    // ORDER_LOG_ACCOUNT itself when the Deribit connector is built; nothing here sets them.
};
