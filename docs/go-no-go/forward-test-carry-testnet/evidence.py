#!/usr/bin/env python3
"""Evidence for the carry forward-test pre-registration (docs/go-no-go/forward-test-carry-testnet.md).

Reads only Deribit's PUBLIC API (no key, no order) and two fill files already committed in this repository, and
prints one JSON document to standard output. Run it from the repository root:

    python3 -I docs/go-no-go/forward-test-carry-testnet/evidence.py > evidence.json

Sections of the output:

  instruments      BTC-PERPETUAL as public/get_instruments lists it on the test network and on the main market
                   (contract, tick, minimum size, fee rates). These are read at run time, so they can change later.
  funding          hourly funding (public/get_funding_rate_history) of BTC-PERPETUAL on both hosts over a fixed
                   window, compared hour by hour and through the carry rule's own daily signal and state.
  ticker           one snapshot of BTC-PERPETUAL's index, mark and last price on both hosts (public/ticker), read at
                   run time: a single reading, not a study.
  open_moves       the main market's 1-minute bars from 08:00 to 08:10 UTC on 365 fixed days: how far the price moves
                   in the first 5 and 10 minutes after the daily decision time.
  window_length    from the committed out-of-sample fills of the G2 carry run: for every possible start day, how long
                   a test that ends at the later of 8 weeks and the first completed round trip, capped at 26 weeks,
                   would last.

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


def funding_rows(host):
    rows, end = {}, FUNDING_TO
    while end > FUNDING_FROM:
        start = max(FUNDING_FROM, end - 30 * DAY)
        for r in get(host, 'get_funding_rate_history', instrument_name='BTC-PERPETUAL',
                     start_timestamp=start, end_timestamp=end):
            if FUNDING_FROM <= r['timestamp'] <= FUNDING_TO:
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


def window_length():
    events = []
    for f in json.load(open(FILLS)):
        after = f['position']
        before = after + f['amount'] if f['direction'] == 'sell' else after - f['amount']
        kind = 'entry' if before == 0 and after < 0 else 'exit' if before < 0 and after == 0 else 'resize'
        events.append((f['time'], kind))

    def ms(s):
        return int(dt.datetime.fromisoformat(s + 'T08:00:00+00:00').timestamp() * 1000)

    def short_at(t):
        short = False
        for tt, k in events:
            if tt > t:
                break
            short = True if k == 'entry' else False if k == 'exit' else short
        return short

    lengths, capped, d, hi = [], 0, ms(OOS_FROM), ms(OOS_TO)
    while d + CAP_DAYS * DAY <= hi:
        # The forward test starts flat: if the run was short on day d, the first decision enters
        entry = d if short_at(d) else next((t for t, k in events if t >= d and k == 'entry'), None)
        exit_ = next((t for t, k in events if entry is not None and t > entry and k == 'exit'), None)
        if exit_ is None or exit_ > d + CAP_DAYS * DAY:
            capped += 1
            lengths.append(CAP_DAYS)
        else:
            lengths.append(max(MIN_DAYS, (exit_ - d) / DAY))
        d += DAY
    s = sorted(lengths)
    return {'fills_file': FILLS, 'fill_kinds': {k: sum(1 for _, x in events if x == k)
                                                for k in ('entry', 'exit', 'resize')},
            'start_days': len(s), 'min_days': MIN_DAYS, 'cap_days': CAP_DAYS,
            'median_days': s[len(s) // 2], 'p75_days': s[int(0.75 * (len(s) - 1))],
            'mean_days': statistics.fmean(s), 'share_reaching_cap_without_round_trip': capped / len(s)}


if __name__ == '__main__':
    print(json.dumps({'read_at_utc': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'),
                      'instruments': instruments(), 'ticker': ticker(), 'funding': funding(), 'open_moves': open_moves(),
                      'window_length': window_length()}, indent=1))
