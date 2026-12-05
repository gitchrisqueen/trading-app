"""Per-fold training summary of a walk-forward's folds.json: why each fold was flat.

For each fold: candidates with at least 30 training trades, the best training score (profit_score) among
them, the best training mean R among them, and the candidate with the most training trades.
Reads only folds.json; prints a Markdown table.
"""
import json
import sys

folds = json.load(open(sys.argv[1]))
print('| Fold | Candidates with >= 30 training trades | Best score among them (R) | Best mean R among them | '
      'Most training trades (candidate) | Candidates with score above 0 |')
print('|---|---|---|---|---|---|')
tot_pos = 0
for f in folds:
    cands = f['candidates']
    big = [c for c in cands if c['n_trades'] >= 30]
    pos = [c for c in cands if c.get('score') is not None and c['score'] > 0]
    tot_pos += len(pos)
    best_s = max((c['score'] for c in big if c.get('score') is not None), default=None)
    best_m = max((c['mean_r'] for c in big if c.get('mean_r') is not None), default=None)
    most = max(cands, key=lambda c: c['n_trades'])
    fmt = lambda v: 'n/a' if v is None else f'{v:.3f}'
    print(f"| {f['fold']} | {len(big)} of {len(cands)} | {fmt(best_s)} | {fmt(best_m)} | "
          f"{most['n_trades']} ({most['candidate_id']}) | {len(pos)} |")
print()
total = sum(len(f['candidates']) for f in folds)
print(f'Training windows with a score above 0, any trade count: {tot_pos} of {total}')
