/*
 * Copyright (c) 2024. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

module.exports = (api) => {
  // The mutation tool (npm run eval:mutation, docs/eval-mutation.md) parses source files with its own Babel 8
  // and calls it without a caller name, so the Babel 7 preset below would refuse to load. Only that run sets
  // STRYKER_PARSE_ONLY, so builds and Jest (babel-jest names itself) are unchanged. .babelrc.js does the same.
  if (api.caller((caller) => !caller) && process.env.STRYKER_PARSE_ONLY === '1') {
    return {};
  }
  return {
    presets: [
      ["@babel/preset-env", { targets: { node: "current" } }]
    ]
  };
};
