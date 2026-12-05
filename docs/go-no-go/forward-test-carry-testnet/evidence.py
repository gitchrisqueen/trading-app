#!/usr/bin/env python3
"""Evidence for the carry forward-test pre-registration (docs/go-no-go/forward-test-carry-testnet.md).

Reads only Deribit's PUBLIC API (no key, no order) and one fill file already committed in this repository, and
prints one JSON document to standard output. Run it from the repository root:

    python3 -I docs/go-no-go/forward-test-carry-testnet/evidence.py \
        > docs/go-no-go/forward-test-carry-testnet/evidence.json

A rerun changes `read_at_utc`, `instruments` and `ticker` (read at run time); the other sections read fixed windows.

Sections of the output:

  instruments      BTC-PERPETUAL as public/get_instruments lists it on the test network and on the main market
                   (contract, tick, minimum size, fee rates). These are read at run time, so they can change later.
  funding          hourly funding (public/get_funding_rate_history) of BTC-PERPETUAL on both hosts over a fixed
                   window, compared hour by hour and through the carry rule's own daily signal and state.
  ticker           one snapshot of BTC-PERPETUAL's index, mark and last price on both hosts (public/ticker), read at
                   run time: a single reading, not a study.
  open_moves       the main market's 1-minute bars from 08:00 to 08:10 UTC on 365 fixed days: how far the price moves
                   in the first 5 and 10 minutes after the daily decision time.
  window_length    the carry rule run on the main market's public hourly funding (2020-04-20 to the end of the
                   funding window), starting FLAT on every possible start day: how long a test that ends at the later
                   of 8 weeks and the first completed round trip, capped at 26 weeks, would last. Two sets of start
                   days: the go/no-go out-of-sample span and the holdout year. As a cross-check, the entries and exits
                   the rule makes over the out-of-sample span are counted beside those in the committed fills of the
                   G2 carry run (the backtest).

The carry signal here re-implements src/strategies/carry.js (signal, direction) in a few lines, for this comparison
only. Python standard library only.
"""

import datetime as dt
import json
import statistics
import time
import urllib.request

HOSTS = ('test.deribit.com', 'www.deribit.com')
HOUR = 3600 * 1000
DAY = 24 * HOUR
UA = {'User-Agent': 'trading-app-evidence'}

# Fixed windows, so a later run reads the same rows
FUNDING_FROM = int(dt.datetime(2025, 12, 10, 8, tzinfo=dt.timezone.utc).timestamp() * 1000)
FUNDING_TO = int(dt.datetime(2026, 12, 5, 6, tzinfo=dt.timezone.utc).timestamp() * 1000)  # inclusive
MOVES_LAST_DAY = int(dt.datetime(2026, 12, 4, 8, tzinfo=dt.timezone.utc).timestamp() * 1000)
MOVES_DAYS = 365

# The frozen carry defaults (docs/benchmark-carry.md)
LOOKBACK_DAYS, ANN_DAYS, ENTRY, EXIT, MIN_COVERAGE = 7, 365, 0.05, 0.0, 0.9

FILLS = 'docs/reports/2026-12-05-go-no-go-results/outputs/runs/gng-g2-carry-a1/fills.json'
OOS_FROM, OOS_TO = '2020-05-01', '2025-11-01'
HOLDOUT_FROM = '2025-12-01'
HISTORY_FROM = int(dt.datetime(2020, 4, 20, 8, tzinfo=dt.timezone.utc).timestamp() * 1000)
MIN_DAYS, CAP_DAYS = 56, 182


def get(host, method, **params):
    query = '&'.join(f'{k}={v}' for k, v in params.items())
    url = f'https://{host}/api/v2/public/{method}?{query}'
    for attempt in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
                return json.load(r)['result']
        except Exception:  # noqa: BLE001 - public read, retried, then raised
            if attempt == 2:
                raise
            time.sleep(1 + attempt)


def instruments():
    keys = ['instrument_name', 'instrument_type', 'settlement_currency', 'contract_size', 'tick_size',
            'min_trade_amount', 'maker_commission', 'taker_commission', 'max_leverage', 'is_active']
    out = {}
    for host in HOSTS:
        rows = get(host, 'get_instruments', currency='BTC', kind='future', expired='false')
        perp = next(r for r in rows if r['instrument_name'] == 'BTC-PERPETUAL')
        out[host] = {'btc_futures_listed': sorted(r['instrument_name'] for r in rows),
                     'BTC-PERPETUAL': {k: perp.get(k) for k in keys}}
    return out


def ticker():
    out = {}
    for host in HOSTS:
        r = get(host, 'ticker', instrument_name='BTC-PERPETUAL')
        out[host] = {k: r.get(k) for k in ('timestamp', 'index_price', 'mark_price', 'last_price')}
    test, main = out[HOSTS[0]], out[HOSTS[1]]
    out['index_difference_usd'] = test['index_price'] - main['index_price']
    out['mark_difference_usd'] = test['mark_price'] - main['mark_price']
    return out


def funding_rows(host, lo=FUNDING_FROM, hi=FUNDING_TO):
    rows, end = {}, hi
    while end > lo:
        start = max(lo, end - 30 * DAY)
        for r in get(host, 'get_funding_rate_history', instrument_name='BTC-PERPETUAL',
                     start_timestamp=start, end_timestamp=end):
            if lo <= r['timestamp'] <= hi:
                rows[r['timestamp']] = r['interest_1h']
        end = start
        time.sleep(0.2)
    return rows


def corr(x, y):
    mx, my = statistics.fmean(x), statistics.fmean(y)
    sxy = sum((a - mx) * (b - my) for a, b in zip(x, y))
    sx = sum((a - mx) ** 2 for a in x) ** 0.5
    sy = sum((b - my) ** 2 for b in y) ** 0.5
    return sxy / (sx * sy)


def signal(rows_by_time, times, now):
    window = [rows_by_time[t] for t in times if now - LOOKBACK_DAYS * DAY < t <= now]
    if len(window) < MIN_COVERAGE * LOOKBACK_DAYS * 24:
        return None
    return sum(window) / len(window) * 24 * ANN_DAYS


def state_path(rows_by_time, days):
    times = sorted(rows_by_time)
    short, out = False, []
    for d in days:
        s = signal(rows_by_time, times, d)
        if s is not None:
            short = s > (EXIT if short else ENTRY)
        out.append(None if s is None else {'short': short, 'signal': s})
    return out


def funding():
    rows = {h: funding_rows(h) for h in HOSTS}
    test, main = rows[HOSTS[0]], rows[HOSTS[1]]
    common = sorted(set(test) & set(main))
    a, b = [test[t] for t in common], [main[t] for t in common]
    first_day = (FUNDING_FROM // DAY) * DAY + 8 * HOUR + LOOKBACK_DAYS * DAY
    days = list(range(first_day, FUNDING_TO + 1, DAY))
    pt, pm = state_path(test, days), state_path(main, days)
    both = [(x, y) for x, y in zip(pt, pm) if x and y]

    def entries(path):
        prev, n, short_days = False, 0, 0
        for x in path:
            if x is None:
                continue
            n += x['short'] and not prev
            short_days += x['short']
            prev = x['short']
        return {'entries': n, 'decisions_short': short_days}

    def ann(x):
        return statistics.fmean(x) * 24 * ANN_DAYS

    return {
        'window_utc': [dt.datetime.fromtimestamp(FUNDING_FROM / 1000, dt.timezone.utc).isoformat(),
                       dt.datetime.fromtimestamp(FUNDING_TO / 1000, dt.timezone.utc).isoformat()],
        'hours': {'test': len(test), 'main': len(main), 'common': len(common)},
        'mean_annualised': {'test': ann(a), 'main': ann(b)},
        'hourly_correlation': corr(a, b),
        'share_of_hours_exactly_zero': {'test': sum(x == 0 for x in a) / len(a),
                                        'main': sum(x == 0 for x in b) / len(b)},
        'daily_decisions_with_both_signals': len(both),
        'daily_decisions_same_state': sum(x['short'] == y['short'] for x, y in both),
        'daily_signal_correlation': corr([x['signal'] for x, _ in both], [y['signal'] for _, y in both]),
        'rule_on_test_funding': entries(pt),
        'rule_on_main_funding': entries(pm),
    }


def open_moves():
    m5, m10 = [], []
    for k in range(MOVES_DAYS):
        t = MOVES_LAST_DAY - k * DAY
        r = get('www.deribit.com', 'get_tradingview_chart_data', instrument_name='BTC-PERPETUAL',
                start_timestamp=t, end_timestamp=t + 10 * 60000, resolution=1)
        if r['ticks'] and r['ticks'][0] == t and len(r['ticks']) >= 10:
            m5.append(abs(r['close'][4] / r['open'][0] - 1))
            m10.append(abs(r['close'][9] / r['open'][0] - 1))
        time.sleep(0.05)

    def q(x, p):
        s = sorted(x)
        return s[int(p * (len(s) - 1))]

    return {'days_requested': MOVES_DAYS, 'days_used': len(m5),
            'last_day_utc': dt.datetime.fromtimestamp(MOVES_LAST_DAY / 1000, dt.timezone.utc).isoformat(),
            'abs_move_08_00_open_to_08_04_close': {p: q(m5, float(p)) for p in ('0.5', '0.95', '0.99')},
            'abs_move_08_00_open_to_08_09_close': {p: q(m10, float(p)) for p in ('0.5', '0.95', '0.99')}}


def daily_states(rows_by_time, days):
    """The rule's signal on each day (None when under minCoverage), by prefix sums, for long spans."""
    import bisect
    times = sorted(rows_by_time)
    prefix = [0.0]
    for t in times:
        prefix.append(prefix[-1] + rows_by_time[t])
    out = []
    for d in days:
        end = bisect.bisect_right(times, d)
        start = bisect.bisect_right(times, d - LOOKBACK_DAYS * DAY)
        n = end - start
        out.append(None if n < MIN_COVERAGE * LOOKBACK_DAYS * 24
                   else (prefix[end] - prefix[start]) / n * 24 * ANN_DAYS)
    return out


def window_length():
    def ms(s):
        return int(dt.datetime.fromisoformat(s + 'T08:00:00+00:00').timestamp() * 1000)

    rows = funding_rows('www.deribit.com', HISTORY_FROM, FUNDING_TO)
    first = (HISTORY_FROM // DAY) * DAY + 8 * HOUR + LOOKBACK_DAYS * DAY
    days = list(range(first, FUNDING_TO + 1, DAY))
    sig = daily_states(rows, days)

    def run(i0):
        """Start flat at day index i0. Returns the test length in days (capped), whether a round trip completed, and
        whether the rule entered at all before the cap."""
        short = False
        for k in range(i0, min(len(days), i0 + CAP_DAYS + 1)):
            x = sig[k]
            if x is None:
                continue  # a skipped day keeps the position
            if not short and x > ENTRY:
                short = True
            elif short and not x > EXIT:
                return max(MIN_DAYS, k - i0), True, True
        return CAP_DAYS, False, short

    def study(lo, hi):
        idx = [i for i, d in enumerate(days) if ms(lo) <= d and d + CAP_DAYS * DAY <= min(ms(hi), days[-1])]
        res = [run(i) for i in idx]
        lengths = sorted(r[0] for r in res)
        return {'start_days': len(idx),
                'first_start_utc': dt.datetime.fromtimestamp(days[idx[0]] / 1000, dt.timezone.utc).isoformat(),
                'last_start_utc': dt.datetime.fromtimestamp(days[idx[-1]] / 1000, dt.timezone.utc).isoformat(),
                'median_days': lengths[len(lengths) // 2], 'p75_days': lengths[int(0.75 * (len(lengths) - 1))],
                'mean_days': statistics.fmean(lengths),
                'share_reaching_cap_without_round_trip': sum(1 for r in res if not r[1]) / len(res),
                'share_with_no_entry_by_cap': sum(1 for r in res if not r[1] and not r[2]) / len(res)}

    # Cross-check against the backtest: the rule's entries and exits over the out-of-sample decision days
    oos = [i for i, d in enumerate(days) if ms(OOS_FROM) <= d < ms(OOS_TO)]
    short, entries, exits = False, 0, 0
    for i in oos:
        x = sig[i]
        if x is None:
            continue
        new = x > (EXIT if short else ENTRY)
        entries += new and not short
        exits += short and not new
        short = new
    kinds = {'entry': 0, 'exit': 0, 'resize': 0}
    for f in json.load(open(FILLS)):
        after = f['position']
        before = after + f['amount'] if f['direction'] == 'sell' else after - f['amount']
        kinds['entry' if before == 0 and after < 0 else 'exit' if before < 0 and after == 0 else 'resize'] += 1
    return {'funding_hours_read': len(rows), 'min_days': MIN_DAYS, 'cap_days': CAP_DAYS,
            'out_of_sample_starts': study(OOS_FROM, OOS_TO),
            'holdout_year_starts': study(HOLDOUT_FROM, '2026-12-05'),
            'cross_check_out_of_sample': {'rule_on_public_funding': {'entries': entries, 'exits': exits},
                                          'backtest_fills_file': FILLS, 'backtest_fill_kinds': kinds}}


if __name__ == '__main__':
    print(json.dumps({'read_at_utc': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'),
                      'instruments': instruments(), 'ticker': ticker(), 'funding': funding(),
                      'open_moves': open_moves(), 'window_length': window_length()}, indent=1))
