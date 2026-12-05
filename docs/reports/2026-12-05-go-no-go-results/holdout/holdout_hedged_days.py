"""Count the holdout days on which the carry account was short at both daily points (its judged days).

Usage: python3 holdout_hedged_days.py gng-holdout-a1-g2/fills.json

Daily points are 08:00 UTC from 2025-12-01 to 2026-12-01 (365 daily returns). A day counts when the position after
the last fill at or before each of its two points is short, the convention of carry_transition_days.py. It also says
on which kind of day each fill fell. Reads only the fills file and prints JSON.
"""
import bisect
import json
import sys
from datetime import datetime, timezone

DAY_MS = 86_400_000
START_MS = int(datetime(2025, 12, 1, 8, tzinfo=timezone.utc).timestamp() * 1000)
fills = json.load(open(sys.argv[1]))
fills = [f for f in fills if f.get('type') == 'fill']
times = [f['time'] for f in fills]


def position_at(ms):
    i = bisect.bisect_right(times, ms)
    return fills[i - 1]['position'] if i else 0


judged = [position_at(START_MS + k * DAY_MS) < 0 and position_at(START_MS + (k + 1) * DAY_MS) < 0 for k in range(365)]
fill_days = []
for f in fills:
    k = -(-(f['time'] - START_MS) // DAY_MS) - 1           # the daily return whose (start, end] holds the fill
    fill_days.append({'time': datetime.fromtimestamp(f['time'] / 1000, timezone.utc).isoformat(),
                      'direction': f['direction'], 'position_after': f['position'],
                      'fee_btc': f['fee'], 'on_judged_day': bool(0 <= k < 365 and judged[k])})
print(json.dumps({'daily_returns': 365, 'judged_days_short_at_both_ends': sum(judged),
                  'zeroed_days': 365 - sum(judged), 'fills': fill_days,
                  'fee_btc_total': sum(f['fee'] for f in fills)}, indent=2))
