// chalk 5 is ESM-only and Jest's CommonJS loader cannot parse it. Tests only
// need chalk's chainable styling to return the text unchanged, so this stub
// is a chainable function whose results behave like the plain string.
const STRING_METHODS = ['padEnd', 'padStart', 'repeat', 'split', 'trim', 'slice', 'substring', 'indexOf',
    'includes', 'replace', 'toUpperCase', 'toLowerCase', 'concat'];

const styled = (text) => {
    const str = String(text);
    return new Proxy(function () {}, {
        get: (target, prop) => {
            // Not a thenable: a proxy with `then` would hang `await chalk`.
            if (prop === 'then') return undefined;
            if (prop === Symbol.toPrimitive) return () => str;
            if (prop === 'toString' || prop === 'valueOf') return () => str;
            if (prop === 'length') return str.length;
            // Whitelist only: String.prototype also has `bold`, `blink`, etc., which are chalk styles.
            if (STRING_METHODS.includes(prop)) return String.prototype[prop].bind(str);
            return chain();
        },
        apply: (target, thisArg, args) => styled(args.join(' ')),
    });
};

const chain = () => styled('');
const chalk = new Proxy(function () {}, {
    get: (target, prop) => {
        if (prop === 'then') return undefined;
        if (prop === 'default') return chalk;
        return chain();
    },
    apply: (target, thisArg, args) => styled(args.join(' ')),
});

module.exports = chalk;
