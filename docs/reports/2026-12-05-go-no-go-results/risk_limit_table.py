"""Table of RISK LIMIT lines by limit, window and role (preregistration section 1 item 1).

Each RISK LIMIT line belongs to the window named by the nearest earlier walk-forward fold line
(`[walkforward] fold k/22 train cNN` or `... test with cNN`); for the costs2x re-runs and the portfolio
run, to the nearest earlier fold or leg line. Reads the gng logs only.
"""
import collections
import re
import sys
from pathlib import Path

LOGS = Path(sys.argv[1])
FOLD = re.compile(r'\[walkforward\] fold (\d+)/22 (train c\d+|test with c\d+)')
C2 = re.compile(r'\[costs2x\].*?fold (\d+)')
LEG = re.compile(r'\[portfolio\] leg (\d+) \(([^)]*)\)')
RL = re.compile(r'RISK LIMIT \| ([a-z-]+) \|.*?action: (\w+)')

rows = collections.Counter()
for log in sorted(LOGS.glob('*-a1.log')):
    window = ('(before any window)', '-')
    for line in log.read_text(errors='replace').splitlines():
        m = FOLD.search(line)
        if m:
            role = 'training' if m.group(2).startswith('train') else 'test'
            window = (f'fold {int(m.group(1)):02d} {m.group(2)}', role)
            continue
        m = C2.search(line)
        if m and 'costs2x' in log.name:
            window = (f'fold {int(m.group(1)):02d} costs2x test', 'test (2x costs)')
            continue
        m = LEG.search(line)
        if m:
            window = (f'leg {m.group(1)} {m.group(2)}', 'test (single run over the OOS span)')
            continue
        m = RL.search(line)
        if m:
            rows[(log.name.replace('-a1.log', ''), m.group(1), m.group(2), window[1], window[0])] += 1

print('| Command | Limit | Action | Role | Window | Lines |')
print('|---|---|---|---|---|---|')
for key in sorted(rows):
    print('| ' + ' | '.join(key) + f' | {rows[key]} |')

print()
print('Totals by command, limit and role:')
print()
print('| Command | Limit | Role | Lines |')
print('|---|---|---|---|')
tot = collections.Counter()
for (cmd, lim, act, role, win), n in rows.items():
    tot[(cmd, lim, role)] += n
for key in sorted(tot):
    print('| ' + ' | '.join(key) + f' | {tot[key]} |')
halts = sorted({(c, r, w) for (c, l, a, r, w) in rows if a == 'halt' and r != 'training'})
print()
print('Halts outside training windows: ' + ('none' if not halts else '; '.join(f'{c} {r} {w}' for c, r, w in halts)))
