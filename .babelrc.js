/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */
//'use strict';

module.exports = (api) => {
    // Same gate as babel.config.js: the mutation tool's own Babel 8 parses sources with no caller name.
    if (api.caller((caller) => !caller) && process.env.STRYKER_PARSE_ONLY === '1') {
        return {};
    }
    return config;
};

const config = {
    presets: ['@babel/preset-env', '@babel/preset-flow'],
    plugins: ["@babel/plugin-transform-modules-commonjs"],
    compact: false, // Enable compact mode
    overrides: [
        {
            test: /\.js$/,
            compact: true, // Force compacting for all JavaScript files
            generatorOpts: {
                shouldPrintComment: (val) => val.indexOf('@license') >= 0,
                minified: true,
                comments: false,
                compact: true,
                auxiliaryCommentBefore: "/* Compacted by Babel */",
                auxiliaryCommentAfter: "/* End of compacted code */",
            },
        },
    ],
};
