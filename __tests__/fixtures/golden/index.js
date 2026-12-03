/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Every golden fixture, in one list. Each fixture names the registry rule (eval/rules.json) it checks.
// See docs/eval-code.md.

module.exports = [].concat(
    require('./candle-rules'),
    require('./zone-shape'),
    require('./zone-lines'),
    require('./freshness'),
    require('./curve'),
    require('./trend'),
    require('./matrix'),
    require('./enhancers'),
    require('./trades'),
    require('./sizing'),
    require('./atr')
);
