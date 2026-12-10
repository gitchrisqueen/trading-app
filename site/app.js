/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The test dashboard (issue #532, part of #530). It reads data/dashboard.json (schema trading-app-dashboard/1); when
 * that file is missing it reads data/dashboard.sample.json and shows the SAMPLE banner. Every render function is pure:
 * data in, an HTML string out, with every data string escaped. Plain browser script, no dependency, no build step.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.Dashboard = api;
        api.boot(root.document, root.fetch.bind(root), api.isPhone(root)).catch(() => api.showError(root.document,
            api.READ_ERROR));
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const SCHEMA = 'trading-app-dashboard/1';
    const DAY_MS = 86400000;
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const LINK_PREFIXES = ['https://github.com/gitchrisqueen/', 'https://gitchrisqueen.github.io/'];
    const STALE_MS = 6 * 3600000;
    const READ_ERROR = 'The data file could not be read. Try again later.';
    // Phones get the folded checklist by default; at most FOLD_OPEN open steps show while it is folded.
    const PHONE_QUERY = '(max-width: 640px)';
    const FOLD_OPEN = 8;
    // Own keys only, so a value such as "constructor" never picks up an inherited property.
    const own = (obj, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key)
        ? obj[key] : null);

    const STATUS = {
        running: {cls: 'ok', icon: 'run', label: 'Running'},
        waiting: {cls: 'wait', icon: 'wait', label: 'Waiting'},
        stopped: {cls: 'bad', icon: 'stop', label: 'Stopped'},
        ended: {cls: 'done', icon: 'end', label: 'Ended'},
        unknown: {cls: 'warn', icon: 'unknown', label: 'Unknown'},
    };

    // The carry testnet account's daily outcome words, in plain words (docs/carry-shadow.md).
    const OUTCOMES = {
        trade: 'the rule called for a trade (no order is placed in this mode)',
        hold: 'no order was due',
        skip: 'the rule skipped the day, so no order was due',
        filled: 'the order filled and the position matches the target',
        'off target': 'orders went out, but the position is more than 10 USD from the target',
        refused: 'the exchange refused the order; nothing was retried',
        unconfirmed: 'the position could not be read after the order, so orders halted',
        halted: 'orders are halted; the account still decides and logs',
        missed: 'no try succeeded today',
    };

    const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
    const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
    const pad = (n) => String(n).padStart(2, '0');

    function parse(iso) {
        const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
        return Number.isNaN(ms) ? null : new Date(ms);
    }
    function fmtDate(iso) {
        const d = parse(iso);
        return d ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` : 'unknown';
    }
    function fmtTime(iso) {
        const d = parse(iso);
        return d ? `${fmtDate(iso)}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC` : 'unknown';
    }
    const fmtNum = (v, digits) => (isNum(v) ? v.toLocaleString('en-US', {
        minimumFractionDigits: digits, maximumFractionDigits: digits,
    }) : 'unknown');
    const fmtPct = (v) => (isNum(v) ? `${fmtNum(v * 100, 1)}%` : 'unknown');
    const fmtBtc = (v, digits) => (isNum(v) ? `${fmtNum(v, digits)} BTC` : 'unknown');
    const fmtUsd = (v) => (isNum(v) ? `${fmtNum(v, 0)} USD` : 'unknown');

    const icon = (name) => '<svg class="icon" aria-hidden="true" focusable="false">'
        + `<use href="icons.svg#i-${name}"/></svg>`;
    const term = (id, text) => `<a class="term" href="glossary.html#${id}">${esc(text)}</a>`;
    const empty = (text) => `<p class="empty">${icon('unknown')}<span>${text}</span></p>`;
    const row = (label, value) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;

    function pill(status) {
        const s = own(STATUS, status) || STATUS.unknown;
        return `<span class="pill pill-${s.cls}">${icon(s.icon)}${s.label}</span>`;
    }

    function safeLink(url) {
        return typeof url === 'string' && LINK_PREFIXES.some((p) => url.startsWith(p)) ? url : null;
    }

    // "now" is passed in so the function stays pure; the data is stale when the next update is over 6 hours late.
    function renderFreshness(d, now) {
        const text = `Updated ${esc(fmtTime(d.generated_at))}. `;
        const next = parse(d.next_update);
        if (!next) return `${text}No next update is scheduled.`;
        if (now && now - next > STALE_MS) {
            return `${text}<span class="stale">${icon('alert')}This data is out of date: the update due `
                + `${esc(fmtTime(d.next_update))} did not arrive.</span>`;
        }
        return `${text}Next update about ${esc(fmtTime(d.next_update))}.`;
    }

    function renderOverview(tests) {
        if (!Array.isArray(tests) || tests.length === 0) {
            return empty('No test has reported yet. Each test appears here after its first export.');
        }
        const items = tests.map((t) => {
            const next = t.next_event && t.next_event.at
                ? `${esc(t.next_event.what || 'next event')}, ${esc(fmtTime(t.next_event.at))}`
                : 'none scheduled';
            const kind = t.judged ? term('judged', 'Judged') : term('unjudged', 'Unjudged');
            return `<li class="test"><div class="test-head"><h3>${esc(t.title || t.id || 'Unnamed test')}</h3>`
                + `${pill(t.status)}</div><p class="test-note">${esc(t.status_note || 'No note.')}</p>`
                + `<dl class="facts">${row('Kind', kind)}${row('Last update', esc(fmtTime(t.last_update)))}`
                + `${row('Next', next)}</dl></li>`;
        });
        return `<ul class="tests">${items.join('')}</ul>`;
    }

    function timeline(p, now) {
        const start = parse(p.point0);
        const cap = parse(p.cap);
        if (!start || !cap || cap <= start) return empty('The test dates are not known yet.');
        const span = Math.round((cap - start) / DAY_MS);
        const run = isNum(p.days_run) ? Math.min(Math.max(p.days_run, 0), span) : 0;
        const min = isNum(p.min_days) ? p.min_days : null;
        const head = now && now < start
            ? `Starts ${esc(fmtTime(p.point0))}`
            : `Day ${esc(run)} of at least ${esc(min === null ? 'unknown' : min)}`;
        const minDay = min === null ? '' : `, day ${esc(min)}`;
        const marker = min === null ? '' : `<line class="tl-min" x1="${min}" x2="${min}" y1="0" y2="12"/>`;
        return `<p class="tl-head">${head}</p>`
            + `<svg class="tl" viewBox="0 0 ${span} 12" preserveAspectRatio="none" aria-hidden="true"`
            + ' focusable="false">'
            + `<rect class="tl-track" x="0" y="3" width="${span}" height="6"/>`
            + `<rect class="tl-fill" x="0" y="3" width="${run}" height="6"/>${marker}</svg>`
            + `<dl class="tl-legend">${row(term('point-0', 'Point 0'), esc(fmtDate(p.point0)))}`
            + `${row(term('test-length', 'Earliest end'), esc(fmtDate(p.earliest_end)) + minDay)}`
            + `${row('Cap', `${esc(fmtDate(p.cap))}, day ${esc(Math.round(span))}`)}</dl>`;
    }

    function signalText(s) {
        if (!s || !isNum(s.annualised)) return 'The signal is not known yet.';
        if (isNum(s.coverage) && s.coverage < 0.9) {
            return `Only ${esc(fmtPct(s.coverage))} of the last 7 days' funding hours were known, under the 90% the `
                + 'rule needs, so it skipped the day and kept its position.';
        }
        const vs = (line) => (s.annualised > line ? 'above' : 'at or below');
        return `${esc(fmtPct(s.annualised))} a year: ${vs(s.entry_threshold)} the ${esc(fmtPct(s.entry_threshold))} `
            + `entry line and ${vs(s.exit_threshold)} the ${esc(fmtPct(s.exit_threshold))} exit line.`;
    }

    function positionText(pos) {
        if (!pos || !pos.state) return 'unknown';
        return pos.state === 'short' ? `${term('short', 'Short')} ${esc(fmtUsd(pos.usd))}` : term('flat', 'Flat');
    }

    function chart(points, key, unit, digits) {
        const pts = (Array.isArray(points) ? points : []).filter((q) => parse(q.t) && isNum(q[key]));
        if (pts.length === 0) {
            return empty(`No ${unit} equity point yet. The first one is logged at the first daily decision.`);
        }
        const W = 360; const H = 224; const L = 64; const R = 12; const T = 36; const B = 52;
        const vals = pts.map((q) => q[key]);
        let lo = Math.min(...vals); let hi = Math.max(...vals);
        if (lo === hi) { const padBy = Math.abs(lo) * 0.01 || 1; lo -= padBy; hi += padBy; }
        const t0 = parse(pts[0].t).getTime(); const t1 = parse(pts[pts.length - 1].t).getTime();
        const x = (q) => L + (t1 === t0 ? (W - L - R) / 2 : ((parse(q.t) - t0) / (t1 - t0)) * (W - L - R));
        const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
        const line = pts.map((q, i) => `${i ? 'L' : 'M'}${x(q).toFixed(1)},${y(q[key]).toFixed(1)}`).join(' ');
        const id = `chart-${key}`;
        const from = fmtDate(pts[0].t); const to = fmtDate(pts[pts.length - 1].t);
        const n = (v) => fmtNum(v, digits);
        const count = `${pts.length} daily ${pts.length === 1 ? 'point' : 'points'}`;
        const desc = `${count} from ${from} to ${to}. First ${n(vals[0])}, `
            + `last ${n(vals[vals.length - 1])}, low ${n(Math.min(...vals))}, high ${n(Math.max(...vals))} ${unit}.`;
        const text = (cls, tx, ty, anchor, body) => `<text class="${cls}" x="${tx}" y="${ty}" text-anchor="${anchor}">`
            + `${esc(body)}</text>`;
        const ytick = (v) => text('ax', L - 6, y(v) + 4, 'end', n(v))
            + `<line class="gridline" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>`;
        const rows = pts.map((q) => `<tr><td>${esc(fmtDate(q.t))}</td><td>${esc(n(q[key]))}</td></tr>`);
        return `<figure class="chart"><figcaption>Paper equity in ${unit}</figcaption>`
            + `<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="${id}-t ${id}-d">`
            + `<title id="${id}-t">Paper equity in ${unit}, by day</title><desc id="${id}-d">${esc(desc)}</desc>`
            + `${ytick(hi)}${ytick(lo)}<line class="axis" x1="${L}" x2="${L}" y1="${T}" y2="${H - B}"/>`
            + `<line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>`
            + `<path class="series" d="${line}"/>`
            + text('ax', L, H - B + 22, 'start', from) + text('ax', W - R, H - B + 22, 'end', to)
            + text('ax ax-title', (L + W - R) / 2, H - 4, 'middle', 'Date (UTC)')
            + text('ax ax-title', L - 6, 16, 'end', unit) + '</svg>'
            + `<details><summary>Show the numbers</summary><table><thead><tr><th scope="col">Day (UTC)</th>`
            + `<th scope="col">Equity (${unit})</th></tr></thead><tbody>${rows.join('')}</tbody></table></details>`
            + '</figure>';
    }

    function watcherText(w) {
        if (!w) return empty('No report from the watcher yet.');
        if (w.stopped) return `<p>${pill('stopped')} The test stopped: ${esc(w.stopped)}</p>`;
        if (w.unit_active === false) {
            const why = esc(w.inactive_reason || 'no reason given');
            return `<p>${pill('unknown')} The test's process is not active: ${why}. `
                + `Last heartbeat ${esc(fmtTime(w.last_heartbeat))}.</p>`;
        }
        const beat = esc(fmtTime(w.last_heartbeat));
        return `<p>${pill('running')} The test's process is active. Last heartbeat ${beat}.</p>`;
    }

    function renderPaper(p, now) {
        if (!p) return empty('No data from the carry paper test yet. It appears after the first export.');
        const s = p.signal || {};
        const t = p.totals || {};
        return `<div class="block block-lead"><h3>Timeline</h3>${timeline(p, now)}</div>`
            + `<div class="block"><h3>Today's ${term('funding-signal', 'funding signal')}</h3>`
            + `<p class="big">${signalText(s)}</p>`
            + `<dl class="facts">${row(term('position', 'Position'), positionText(p.position))}`
            + `${row(term('coverage', 'Coverage'), esc(fmtPct(s.coverage)))}</dl></div>`
            + `<div class="block"><h3>${term('watcher', 'Watcher')}</h3>${watcherText(p.watcher)}</div>`
            + `<div class="block block-wide"><h3>${term('equity', 'Paper equity')}</h3>`
            + '<p class="chart-note">While the account is short, its USD value stays about flat by design, and its BTC '
            + 'value moves with the bitcoin price.</p><div class="charts">'
            + `${chart(p.equity, 'btc', 'BTC', 4)}${chart(p.equity, 'usd', 'USD', 0)}</div>`
            + `<dl class="facts facts-row">${row(term('fill', 'Fills'), esc(fmtNum(t.fills, 0)))}`
            + `${row(term('funding', 'Funding earned'), esc(fmtBtc(t.funding_btc, 5)))}`
            + `${row(term('fee', 'Fees paid'), esc(fmtBtc(t.fees_btc, 5)))}`
            + `${row(term('decided-days', 'Days decided'), esc(fmtNum(p.days_decided, 0)))}`
            + `${row(term('decided-days', 'Days missed'), esc(fmtNum(p.days_missed, 0)))}</dl></div>`
            + `<p class="fixed-note">${esc(p.note || 'Judged once at the end; no early stop for success.')}</p>`;
    }

    // A signed USD position, negative when short (the exchange's sign).
    function signedPosition(usd) {
        if (!isNum(usd)) return 'unknown';
        if (usd === 0) return term('flat', 'Flat');
        return `${usd < 0 ? term('short', 'Short') : term('long', 'Long')} ${esc(fmtUsd(Math.abs(usd)))}`;
    }

    function ordersTable(orders) {
        if (orders.length === 0) return empty('No order yet. Orders appear here when the rule changes the position.');
        const td = (label, v, cls) => `<td data-label="${label}"${cls ? ` class="${cls}"` : ''}>${esc(v)}</td>`;
        const body = orders.slice(0, 10).map((o) => `<tr>${td('Time (UTC)', fmtTime(o.at))}`
            + `${td('Side', o.side || 'unknown')}${td('Amount', fmtUsd(o.amount_usd), 'num')}`
            + `${td('Result', o.state || 'unknown')}${td('Reason', o.reason || 'none given')}</tr>`);
        return `<table class="stack"><thead><tr><th scope="col">Time (UTC)</th><th scope="col">Side</th>`
            + `<th scope="col" class="num">Amount</th><th scope="col">${term('order-states', 'Result')}</th>`
            + `<th scope="col">Reason</th></tr></thead><tbody>${body.join('')}</tbody></table>`;
    }

    function renderTestnet(c) {
        if (!c) return empty('No data from the carry testnet account yet. It appears after the first export.');
        const s = c.last_status;
        const status = s
            ? `<p class="big">${esc(fmtTime(s.at))}: ${esc(s.outcome || 'unknown')}, `
                + `${esc(own(OUTCOMES, s.outcome) || 'see the order log')}.</p>`
                + `<dl class="facts">${row(term('position', 'Position'), signedPosition(s.position_usd))}`
                + `${row('Target', signedPosition(s.target_usd))}`
                + `${row(term('equity', 'Testnet equity'), esc(fmtBtc(s.equity_btc, 4)))}`
                + `${row(term('alert', 'Alerts, last 24 hours'), esc(fmtNum(c.alerts_24h, 0)))}</dl>`
            : empty('No daily status yet. The first one is logged at the first 08:00 UTC decision.');
        const orders = Array.isArray(c.orders) ? c.orders.slice().sort((a, b) => (b.at > a.at ? 1 : -1)) : [];
        const note = esc(c.note || 'Tests the order path, not the strategy.');
        return `<p class="flag">${icon('alert')}<span>${term('unjudged', 'Unjudged')}: ${note}</span></p>`
            + `<div class="block block-wide"><h3>Daily status</h3>${status}</div>`
            + `<div class="block block-wide"><h3>Orders</h3>${ordersTable(orders)}</div>`;
    }

    const foldLabel = (expanded, total) => (expanded ? 'Show fewer steps' : `Show all ${total} steps`);

    // The checklist: a progress bar, then every step in issue order (the test's sequence), each marked done or not
    // done. Folded (the phone default), only the first FOLD_OPEN open steps show; the toggle appears only when
    // folding hides something.
    function checklist(list, folded) {
        const open = list.filter((i) => !i.done);
        const done = list.length - open.length;
        const more = open.length - FOLD_OPEN;
        const folds = done > 0 || more > 0;
        // The position of each open step among the open steps, so folding keeps the first FOLD_OPEN of them.
        const openAt = new Map(open.map((i, n) => [i, n]));
        const item = (i) => {
            const fold = folds && (i.done || openAt.get(i) >= FOLD_OPEN) ? ` data-fold${folded ? ' hidden' : ''}` : '';
            return `<li class="${i.done ? 'is-done' : ''}"${fold}>${icon(i.done ? 'done' : 'todo')}`
                + `<span>${esc(i.item)}</span><span class="visually-hidden">${i.done ? ', done' : ', not done'}</span>`
                + '</li>';
        };
        const label = `${done} of ${list.length} steps done`;
        const moreLine = more > 0 ? `<p class="steps-more" data-fold-more${folded ? '' : ' hidden'}>and ${more} more `
            + `open ${more === 1 ? 'step' : 'steps'}</p>` : '';
        const button = folds ? `<button type="button" class="fold" id="t28-fold" aria-expanded="${!folded}" `
            + `aria-controls="t28-steps" data-total="${list.length}">${foldLabel(!folded, list.length)}</button>` : '';
        return `<p class="big" id="t28-progress-label">${label}.</p>`
            + `<progress class="progress" id="t28-progress" max="${list.length}" value="${done}" `
            + `aria-labelledby="t28-progress-label">${label}</progress>`
            + `<ol class="steps" id="t28-steps">${list.map(item).join('')}</ol>`
            + `${moreLine}${button}`;
    }

    // True at phone widths (PHONE_QUERY), where the futures checklist starts folded.
    const isPhone = (win) => typeof win.matchMedia === 'function' && win.matchMedia(PHONE_QUERY).matches;

    // Once the futures test has a verdict: the word, the one fixed line, and the steps behind a collapsed toggle.
    // Only `passed` and `failed` are verdicts; any other value is treated as unset and never shown.
    const VERDICTS = {passed: 'Passed', failed: 'Failed'};
    const ENDED_LINE = 'This test uses licensed market data, so its numbers stay private.';
    const NOT_RUN = 'Not run: the test ended';
    const stepsLabel = (expanded) => (expanded ? 'Hide the test\'s steps' : 'Show the test\'s steps');

    // The ended view. Unfinished steps read as not run, never by their label, so no step hints at a result.
    function renderEnded(word, list) {
        const item = (i) => `<li class="${i.done ? 'is-done' : ''}">${icon(i.done ? 'done' : 'todo')}`
            + `<span>${esc(i.done ? i.item : NOT_RUN)}</span>`
            + `<span class="visually-hidden">${i.done ? ', done' : ', not run'}</span></li>`;
        const steps = list.length === 0 ? ''
            : '<button type="button" class="fold" id="t28-steps-toggle" aria-expanded="false" '
                + `aria-controls="t28-steps">${stepsLabel(false)}</button>`
                + `<ol class="steps" id="t28-steps" hidden>${list.map(item).join('')}</ol>`;
        return `<div class="verdict">${pill('ended')}<p class="verdict-word" id="t28-verdict">`
            + `<span class="verdict-label">Verdict</span><strong>${word}</strong></p></div>`
            + `<p class="fixed-note">${ENDED_LINE}</p>${steps}`;
    }

    // Opens or closes the ended view's steps; false when the page has no such toggle.
    function setSteps(doc, expanded) {
        const btn = doc.getElementById('t28-steps-toggle');
        if (!btn) return false;
        btn.setAttribute('aria-expanded', String(expanded));
        btn.textContent = stepsLabel(expanded);
        doc.getElementById('t28-steps').hidden = !expanded;
        return true;
    }

    // Opens or folds the checklist in the page; false when the page has no toggle.
    function setFold(doc, expanded) {
        const btn = doc.getElementById('t28-fold');
        if (!btn) return false;
        btn.setAttribute('aria-expanded', String(expanded));
        btn.textContent = foldLabel(expanded, btn.getAttribute('data-total'));
        doc.querySelectorAll('[data-fold]').forEach((el) => { el.hidden = !expanded; });
        doc.querySelectorAll('[data-fold-more]').forEach((el) => { el.hidden = expanded; });
        return true;
    }

    function renderFutures(f, folded) {
        if (!f) return empty('No data on the futures test yet. It appears after the first export.');
        const list = Array.isArray(f.checklist) ? f.checklist : [];
        const word = own(VERDICTS, f.verdict);
        if (word) return renderEnded(word, list);
        const steps = list.length === 0
            ? empty('The checklist could not be read from GitHub.')
            : checklist(list, folded === true);
        const url = `https://github.com/gitchrisqueen/trading-app/issues/${f.issue}`;
        const issue = isNum(f.issue) ? ` Tracked on GitHub in <a href="${url}">issue #${f.issue}</a>.` : '';
        const results = f.results_published
            ? 'The verdict is published: see past results below.'
            : 'This test uses licensed market data, so its numbers stay private. When it ends, this page shows only '
                + 'the verdict: passed or failed.';
        return `${steps}<p class="fixed-note">${results}${issue}</p>`;
    }

    function renderPast(list) {
        if (!Array.isArray(list) || list.length === 0) return empty('No past result yet.');
        return `<ul class="results">${list.map((r) => {
            const url = safeLink(r.link);
            const title = url ? `<a href="${esc(url)}">${esc(r.title)}</a>` : esc(r.title);
            return `<li><h3>${title}</h3><p>${esc(r.summary || '')}</p></li>`;
        }).join('')}</ul>`;
    }

    // Data in, HTML strings out, keyed by the element id they fill. A file that breaks a renderer gives an error.
    // opts.foldSteps folds the futures checklist (the phone default).
    function render(d, now, opts) {
        if (!d || d.schema !== SCHEMA) {
            const got = d && d.schema ? `"${esc(d.schema)}"` : 'no schema';
            return {error: `This page reads ${SCHEMA} data, but the file says ${got}. Nothing is shown.`};
        }
        try {
            return {
                freshness: renderFreshness(d, now),
                'overview-body': renderOverview(d.tests),
                'paper-body': renderPaper(d.carry_paper, parse(d.generated_at)),
                'testnet-body': renderTestnet(d.carry_testnet),
                'futures-body': renderFutures(d.futures_t28, Boolean(opts && opts.foldSteps)),
                'past-body': renderPast(d.past_results),
            };
        } catch (e) {
            return {error: READ_ERROR};
        }
    }

    function showError(doc, text) {
        const el = doc.getElementById('load-error');
        el.textContent = text;
        el.hidden = false;
        doc.getElementById('freshness').textContent = READ_ERROR;
    }

    // Live data first; the committed sample only when the live file is missing or unreadable.
    async function load(fetchFn) {
        for (const [url, sample] of [['data/dashboard.json', false], ['data/dashboard.sample.json', true]]) {
            try {
                const res = await fetchFn(url, {cache: 'no-store'});
                if (res.ok) return {data: await res.json(), sample};
            } catch (e) { /* try the next file */ }
        }
        return {data: null, sample: false};
    }

    // `narrow` is true at phone widths (PHONE_QUERY), where the futures checklist starts folded.
    async function boot(doc, fetchFn, narrow) {
        const {data, sample} = await load(fetchFn);
        const out = data ? render(data, new Date(), {foldSteps: narrow === true})
            : {error: 'The data file could not be loaded. Try again later.'};
        if (sample || (data && data.sample === true)) doc.getElementById('sample-banner').hidden = false;
        if (out.error) {
            showError(doc, out.error);
            return out;
        }
        Object.keys(out).forEach((id) => { doc.getElementById(id).innerHTML = out[id]; });
        const fold = doc.getElementById('t28-fold');
        if (fold && typeof fold.addEventListener === 'function') {
            fold.addEventListener('click', () => setFold(doc, fold.getAttribute('aria-expanded') !== 'true'));
        }
        const steps = doc.getElementById('t28-steps-toggle');
        if (steps && typeof steps.addEventListener === 'function') {
            steps.addEventListener('click', () => setSteps(doc, steps.getAttribute('aria-expanded') !== 'true'));
        }
        return out;
    }

    return {SCHEMA, READ_ERROR, PHONE_QUERY, render, load, boot, showError, setFold, setSteps, isPhone, esc, fmtTime,
        fmtDate,
        fmtPct, safeLink, signalText, chart, renderOverview, renderPaper, renderTestnet, renderFutures, renderPast};
});
