'use strict';
// Count #300/#307 events (netted_entry anomalies, by outcome) in the frozen gng run folders, using the
// trade-log code of a later commit (master after #300 and #307). Read-only on the run folders.
const fs = require('fs');
const path = require('path');
// Usage: node count_anomalies.js <run checkout root> <path to src/backtest/tradelog.js of a commit with #300 and #307>
const G = path.resolve(process.argv[2]);
const {buildTradeLog} = require(path.resolve(process.argv[3]));
const dirs = [];
for (const wf of fs.readdirSync(path.join(G, 'walkforward'))) {
    const base = path.join(G, 'walkforward', wf);
    for (const r of fs.readdirSync(path.join(base, 'runs'))) dirs.push({group: wf, run: path.join(base, 'runs', r)});
    const c2 = path.join(base, 'costs2x');
    if (fs.existsSync(c2)) {
        for (const id of fs.readdirSync(c2)) {
            const rr = path.join(c2, id, 'runs');
            if (!fs.existsSync(rr)) continue;
            for (const r of fs.readdirSync(rr)) dirs.push({group: wf + '/costs2x', run: path.join(rr, r)});
        }
    }
}
for (const r of fs.readdirSync(path.join(G, 'runs'))) {
    if (r.startsWith('gng-g2-v01c-portfolio-a1-0')) {
        dirs.push({group: 'gng-g2-v01c-portfolio-a1', run: path.join(G, 'runs', r)});
    }
}
const out = {};
for (const {group, run} of dirs) {
    const lf = path.join(run, 'ledger.json');
    if (!fs.existsSync(lf)) continue;
    const ledger = JSON.parse(fs.readFileSync(lf, 'utf8'));
    const requests = JSON.parse(fs.readFileSync(path.join(run, 'requests.json'), 'utf8'));
    const eth = run.includes('ETH-PERPETUAL');
    const spec = {inverse: true, settlementCurrency: eth ? 'ETH' : 'BTC'};
    const log = buildTradeLog({ledger, requests, spec});
    const g = out[group] || (out[group] = {runs: 0, test_runs: 0, trades: 0, test_trades: 0,
        netted_entry: {reduced: 0, closed: 0, flipped: 0}, netted_entry_in_test: 0, examples: []});
    const isTest = /-test-/.test(path.basename(run)) || group.endsWith('/costs2x') || group.includes('portfolio');
    g.runs++; if (isTest) g.test_runs++;
    const n = (log.trades || []).length; g.trades += n; if (isTest) g.test_trades += n;
    for (const a of log.anomalies || []) {
        if (a.type !== 'netted_entry') continue;
        g.netted_entry[a.outcome]++;
        if (isTest) g.netted_entry_in_test++;
        if (g.examples.length < 5) {
            g.examples.push({run: path.basename(run), time: a.time, outcome: a.outcome, amount: a.amount});
        }
    }
}
console.log(JSON.stringify(out, null, 2));
