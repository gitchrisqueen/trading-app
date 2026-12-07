/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * A minimal order-log writer for the carry shadow (issue #405): one JSON object per line, appended synchronously.
 * The shadow writes only through the `{append(line)}` interface, so part 2 (#406) can put the shared order-event log
 * of #313 behind it without touching the shadow.
 */

const fs = require('fs');
const path = require('path');

/**
 * @param {string} file  an absolute path
 * @returns {{append: function(Object): void}}
 */
function createJsonlWriter(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) {
        throw new Error(`the order log must be an absolute path; got ${JSON.stringify(file)}`);
    }
    return {append: (line) => fs.appendFileSync(file, JSON.stringify(line) + '\n')};
}

module.exports = {createJsonlWriter};
