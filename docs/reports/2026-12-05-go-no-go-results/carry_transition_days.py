"""What the carry judged series leaves out: the days it sets to 0 and the costs paid on them.

Usage: python3 carry_transition_days.py <ledger.json or fills.json> <judged-daily.json>

The first file is the carry run's ledger.json, or fills.json, its fill entries only (committed beside this report
under outputs/runs/gng-g2-carry-a1/); the script reads only entries of type `fill`, so both give the same result.

Section 4C of the pre-registration sets the judged series to 0 on every daily return that does not start and end
short. This script counts those days, finds every fill (the carry benchmark trades only `carry|rebalance` orders),
and splits the fills' fees and an estimate of their slippage into fills inside a judged day and fills on a zeroed day.
Then, for information only, it charges the zeroed-day fills' fees and slippage to the judged series on the day they
happened and prints the Sharpe ratio of that series. That figure decides nothing (section 4C fixes the series).

Slippage estimate: section 1's 2 ticks ($1.00) per fill on an inverse contract cost about amount * 1.00 / price^2 BTC.
Costs are taken as a share of the BTC equity at the fill, which equals the share of USD equity at that moment, and
in USD at the fill price (the account starts with 1 BTC, so USD amounts depend on the BTC price path).
"""
import bisect
import json
import math
import sys
from datetime import datetime
from pathlib import Path

DAY_MS = 86_400_000
SLIPPAGE_USD = 1.00
ledger = json.load(open(Path(sys.argv[1])))
judged = json.load(open(Path(sys.argv[2])))
points = judged['points']

fills = [e for e in ledger if e.get('type') == 'fill']
fill_times = [f['time'] for f in fills]


def position_at(ms):
    """Position after the last fill at or before ms (0 before the first fill)."""
    i = bisect.bisect_right(fill_times, ms)
    return fills[i - 1]['position'] if i else 0


def ms_of(iso):
    return int(datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp() * 1000)


days = []
for p in points:
    end = ms_of(p['time'])
    start = end - DAY_MS
    days.append({'start': start, 'end': end, 'r': p['r'],
                 'short_both': position_at(start) < 0 and position_at(end) < 0})

starts = [d['start'] for d in days]
transitions = {'flat_to_short': 0, 'short_to_flat': 0, 'resize_while_short': 0, 'other': 0}
cost = {'in_series': {'fills': 0, 'fee_share': 0.0, 'slip_share': 0.0, 'fee_usd': 0.0, 'slip_usd': 0.0},
        'zeroed': {'fills': 0, 'fee_share': 0.0, 'slip_share': 0.0, 'fee_usd': 0.0, 'slip_usd': 0.0}}
charge = [0.0] * len(days)
prev = 0
for f in fills:
    pos = f['position']
    if prev == 0 and pos < 0:
        transitions['flat_to_short'] += 1
    elif prev < 0 and pos == 0:
        transitions['short_to_flat'] += 1
    elif prev < 0 and pos < 0:
        transitions['resize_while_short'] += 1
    else:
        transitions['other'] += 1
    prev = pos
    equity = f['equity'] if f['equity'] else 1.0
    fee_share = f['fee'] / equity
    slip_share = f['amount'] * SLIPPAGE_USD / (f['price'] ** 2) / equity
    k = bisect.bisect_left(starts, f['time']) - 1          # the daily return whose (start, end] holds the fill
    k = max(0, min(k, len(days) - 1))
    if days[k]['start'] < f['time'] <= days[k]['end'] and days[k]['short_both']:
        bucket = 'in_series'
    else:
        bucket = 'zeroed'
        if days[k]['start'] < f['time'] <= days[k]['end']:
            charge[k] += fee_share + slip_share
    cost[bucket]['fills'] += 1
    cost[bucket]['fee_share'] += fee_share
    cost[bucket]['slip_share'] += slip_share
    cost[bucket]['fee_usd'] += f['fee'] * f['price']                  # BTC fee valued at the fill price
    cost[bucket]['slip_usd'] += f['amount'] * SLIPPAGE_USD / f['price']


def sharpe(xs):
    n = len(xs)
    m = sum(xs) / n
    sd = math.sqrt(sum((x - m) ** 2 for x in xs) / (n - 1))
    return m / sd * math.sqrt(365)


base = [d['r'] for d in days]
charged = [d['r'] - c for d, c in zip(days, charge)]
out = {
    'daily_returns': len(days),
    'judged_days_short_at_both_ends': sum(d['short_both'] for d in days),
    'judged_days_nonzero': sum(1 for d in days if d['r'] != 0),
    'zeroed_days': sum(1 for d in days if not d['short_both']),
    'fills': len(fills),
    'transitions': transitions,
    'costs_as_share_of_equity': cost,
    'sharpe_judged_series': sharpe(base),
    'sharpe_judged_series_with_zeroed_day_fill_costs_charged': sharpe(charged),
    'note': 'information only; section 4C fixes the judged series and nothing here changes a criterion',
}
print(json.dumps(out, indent=2))
