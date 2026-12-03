/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Finds absolute local file paths in text and in JSON values. The trial ledger is committed to a public repo, so a
 * record must never carry the folder layout of the machine that wrote it (a home directory names its owner). See
 * docs/eval-trials.md, "Local paths". Pure: no file access.
 *
 * A path is recognised by its start, which must follow the start of the text, white space, a quote, a bracket, "=",
 * "," or ":". That keeps `data/deribit/x.csv`, `a/b`, dates such as 2019/05/01 and URLs such as
 * `https://host/a/b` out. What it finds:
 *   - a POSIX absolute path with two segments or more (`/home/x/y`, `/opt/data`), or one of a few well-known roots
 *     on their own (`/tmp`, `/root`, `/Users`),
 *   - a `~/` or `~user/` path,
 *   - a Windows drive path (`C:\x`, `c:/x`) or a UNC path (`\\host\share`),
 *   - a `file://` URL.
 *
 * Two cases that the start rule alone gets wrong are handled on top of it:
 *   - A folder name can hold a space (`/Users/Jane Doe/work/x.csv`). A space belongs to the path when the next word
 *     holds a `/` or `\` and does not itself start a new path, so the rest of the path is not left behind.
 *   - A home directory glued to the letters before it (`opened/home/jane/x`) is not a relative path. It is found when
 *     the letters before `/home/<name>`, `/Users/<name>` or `/root/<name>` are one plain word with no `/` or `:` (so
 *     `https://host/home/page` and `docs/api/home/x` are left alone).
 */
'use strict';

const NAME = String.raw`[\w.~@%+$-]`;
// A well-known root on its own ends at the end of the text, a space, a quote, or a full stop that ends a sentence
const ROOT_END = String.raw`(?![\w~@%+$-]|\.\w)`;
const PATH_START = [
    String.raw`\/${NAME}+\/${NAME}`,
    String.raw`\/(?:home|Users|root|tmp|var|etc|opt|mnt|usr|srv|Volumes|private)${ROOT_END}`,
    String.raw`~[\w-]*\/`,
    String.raw`[A-Za-z]:[\\/]`,
    String.raw`\\\\[\w.$-]+\\[\w.$-]`,
    String.raw`file:\/\/\/?[\w.~-]`,
].join('|');
const BOUNDARY = String.raw`(^|[\s'"(=,:;|>)\]}&*!#\[{<` + '`' + String.raw`])`;
const STOP = String.raw`\s'"` + '`' + String.raw`<>|,;)\]`;
// A space is part of the path when the next word holds a separator and does not itself start a path
const REST = String.raw`(?:[^${STOP}]|[ ](?![\\/~]|[A-Za-z]:[\\/])(?=[^${STOP}]*[\\/]))*`;
const SOURCE = `${BOUNDARY}(${PATH_START})${REST}`;
// The word before the root starts at a boundary other than `:` (a port such as `host:8080/home/x` is a URL)
const GLUED_LEAD = String.raw`(^|[\s'"(=,;|>)\]}&*!#\[{<` + '`' + String.raw`])`;
const GLUED = `${GLUED_LEAD}([\\w.-]+)(\\/(?:home|Users|root)\\/${NAME}+${REST})`;

const HOME_ROOTS = new RegExp(String.raw`^(?:\/(?:home|Users|root)${ROOT_END}|~)`);

/** What kind of path a matched start is: `home-directory`, `windows-path`, `file-url` or `absolute-path`. */
function kindOf(start) {
    if (HOME_ROOTS.test(start)) {
        return 'home-directory';
    }
    if (/^[A-Za-z]:[\\/]/.test(start) || start.startsWith('\\\\')) {
        return 'windows-path';
    }
    if (start.startsWith('file:')) {
        return 'file-url';
    }
    return 'absolute-path';
}

/** The kind of the first local path in `text`, or null when there is none. */
function localPathKind(text) {
    if (typeof text !== 'string') {
        return null;
    }
    const m = new RegExp(SOURCE).exec(text);
    if (m) {
        return kindOf(m[2]);
    }
    return new RegExp(GLUED).test(text) ? 'home-directory' : null;
}

/**
 * Every local path in a JSON value: `[{field, kind}]`, with `field` the dotted position of the string (keys of
 * objects are checked too, and reported as `<field>.<key> (key)`). The path itself is never returned, so an
 * error that names the field does not repeat it.
 */
function findLocalPaths(value, field = '') {
    const found = [];
    const walk = (v, where) => {
        if (typeof v === 'string') {
            const kind = localPathKind(v);
            if (kind) {
                found.push({field: where || '(value)', kind});
            }
        } else if (Array.isArray(v)) {
            v.forEach((item, i) => walk(item, `${where}[${i}]`));
        } else if (v !== null && typeof v === 'object') {
            for (const key of Object.keys(v)) {
                const kind = localPathKind(key);
                const label = kind ? '<key>' : key;                 // a key that is a path is never repeated
                const at = where ? `${where}.${label}` : label;
                if (kind) {
                    found.push({field: `${at} (key)`, kind});
                }
                walk(v[key], at);
            }
        }
    };
    walk(value, field);
    return found;
}

/**
 * Text with its local paths removed: a path under `repoRoot` becomes the path relative to it, any other becomes
 * `<local-path>`. For free text that a run produces and cannot choose (an error message), where refusing would
 * lose the record of what happened.
 */
function redactLocalPaths(text, repoRoot) {
    if (typeof text !== 'string') {
        return text;
    }
    let out = text;
    if (repoRoot) {
        let root = repoRoot;
        while (root.length > 1 && (root.endsWith('/') || root.endsWith('\\'))) {
            root = root.slice(0, -1);
        }
        const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(`${escaped}(?:[\\\\/]|(?![\\w.-]))`, 'g'), '');
    }
    out = out.replace(new RegExp(SOURCE, 'g'), (all, lead) => `${lead}<local-path>`);
    return out.replace(new RegExp(GLUED, 'g'), (all, lead, word) => `${lead}${word}<local-path>`);
}

module.exports = {localPathKind, findLocalPaths, redactLocalPaths};
