#!/usr/bin/env python3
"""
The verdict on the frozen rules of the bot's lab: adds the costs the lab leaves out to every trade
written by labcheck.ts (wider spreads by hour, interest overnight) and holds the result against the
bar in README.md, "The bot's own lab: do its best rules hold on older years?".

    python labcheck.py <rules.json> <folder with trades.csv and random.json> <spreads.json> <rates folder>
    python labcheck.py --selftest

The last line printed is RESULT {...}, for the research journal.
"""
import json
import os
import re
import sys

import numpy as np
import pandas as pd

from carry_daily import load_rates
from common import SPREAD

MARKUP = 0.0104                  # the broker's cut on overnight interest, a year (as in patterns.py)
CUTOFF = pd.Timestamp('2023-10-01', tz='UTC')
MIN_TRADES = 200
MIN_PAIR_TRADES = 20
BREADTH = 0.6
T_POOL, T_SHOWN, T_OTHER = 2.0, 2.5, 3.0


def wall(t):
    """The broker's clock (New York + 7 hours) for UTC times."""
    return t.tz_convert('America/New_York').tz_localize(None) + pd.Timedelta(hours=7)


def nights_between(t0, t1):
    """Interest nights from opening to closing: one per change of the broker's day, three into Thursday."""
    d0, d1 = wall(t0).normalize(), wall(t1).normalize()
    first = min(d0.min(), d1.min())
    days = pd.date_range(first, max(d0.max(), d1.max()), freq='D')
    weight = np.where(days.dayofweek == 3, 3, np.where(days.dayofweek < 5, 1, 0))
    total = np.cumsum(weight)
    pos = lambda d: ((d - first) // pd.Timedelta(days=1)).to_numpy()
    return total[pos(d1)] - total[pos(d0)]


def add_costs(trades, prof, rates):
    """The result of every trade in R after the costs the lab leaves out."""
    T = trades.copy()
    t0 = pd.DatetimeIndex(pd.to_datetime(T['entry_t'], unit='s', utc=True))
    t1 = pd.DatetimeIndex(pd.to_datetime(T['exit_t'], unit='s', utc=True))
    T['t0'] = t0
    buy = (T['side'] == 'buy').to_numpy()
    paid_at = np.where(buy, wall(t0).hour, wall(t1).hour)        # a buy pays the spread going in, a sell coming out
    extra = np.zeros(len(T))
    swap = np.zeros(len(T))
    nights = nights_between(t0, t1)
    r = rates.shift(1)
    for sym, idx in T.groupby('symbol').indices.items():
        pip = 0.01 if sym.endswith('JPY') else 0.0001
        by_hour = np.array([prof[sym]['tick_weighted'] if v is None else v for v in prof[sym]['by_server_hour']], float)
        extra[idx] = np.maximum(by_hour[paid_at[idx]] - SPREAD[sym], 0) * pip
        base, quote = sym[:3], sym[3:]
        diff = (r[base] - r[quote]).dropna() / 100
        at = np.searchsorted(diff.index.values, t0[idx].values, side='right') - 1
        interest = np.where(at >= 0, diff.to_numpy()[np.maximum(at, 0)], 0.0)
        side = np.where(buy[idx], 1.0, -1.0)
        swap[idx] = nights[idx] / 365 * (side * interest - MARKUP) * T['entry'].to_numpy()[idx]
    per_price = (T['units'] * T['q2u'] / T['risk']).to_numpy()   # R for a move of 1 in the price
    T['spread_r'] = -extra * per_price
    T['swap_r'] = swap * per_price
    T['net_r'] = T['r'] + T['spread_r'] + T['swap_r']
    return T


def weeks_of(T, start, end):
    """The sum of R of the trades opened in each week of the period, weeks without trades included."""
    first = start.tz_localize(None).normalize()
    first -= pd.Timedelta(days=first.dayofweek)
    count = int((end.tz_localize(None) - first) // pd.Timedelta(days=7)) + 1
    week = ((pd.DatetimeIndex(T['t0']).tz_localize(None) - first) // pd.Timedelta(days=7)).to_numpy()
    return np.bincount(week, weights=T['net_r'].to_numpy(), minlength=count)


def t_of(x):
    sd = x.std(ddof=1) if len(x) > 2 else 0.0
    return float(x.mean() / sd * np.sqrt(len(x))) if sd > 0 else 0.0


def judge(T, start, end):
    half = start + (end - start) / 2
    out = {'n': len(T), 'labR': float(T['r'].mean()) if len(T) else 0.0, 'spreadR': float(T['spread_r'].mean()) if len(T) else 0.0,
           'swapR': float(T['swap_r'].mean()) if len(T) else 0.0, 'netR': float(T['net_r'].mean()) if len(T) else 0.0,
           't': t_of(weeks_of(T, start, end)) if len(T) else 0.0}
    a, b = T[T['t0'] < half], T[T['t0'] >= half]
    out['first'], out['second'] = (float(x['net_r'].mean()) if len(x) else 0.0 for x in (a, b))
    per = T.groupby('symbol')['net_r'].agg(['size', 'mean'])
    per = per[per['size'] >= MIN_PAIR_TRADES]
    out['pairs'], out['pairsUp'] = int(len(per)), int((per['mean'] > 0).sum())
    return out


def main(rules_path, folder, spreads, rates_folder):
    rules = json.load(open(rules_path))
    prof = json.load(open(spreads))
    raw = pd.read_csv(os.path.join(folder, 'trades.csv'))
    raw['symbol'] = raw['symbol'].astype(str)
    rates, _ = load_rates(rates_folder, CUTOFF)
    T = add_costs(raw, prof, rates)
    if (T['t0'] >= CUTOFF).any() or pd.to_datetime(T['exit_t'], unit='s', utc=True).max() >= CUTOFF:
        raise SystemExit('a trade after the cut-off')
    start, end = T['t0'].min(), CUTOFF
    by_rule = dict(tuple(T.groupby('rule')))
    none = T.iloc[:0]
    print(f'{T["symbol"].nunique()} pairs, {start:%Y-%m-%d} to {end:%Y-%m-%d} · {len(T[T["kind"] == "rule"])} trades of the {len(rules)} frozen rules')

    shown = [x['id'] for x in rules if x['shown']]
    six = T[T['rule'].isin(shown)]
    p = judge(six, start, end)
    ok = p['netR'] > 0 and p['t'] >= T_POOL and p['first'] > 0 and p['second'] > 0
    print(f"\n=== THE SIX TOGETHER: {p['n']} trades\n"
          f"lab's costs {p['labR']:+.3f}R · wider spreads {p['spreadR']:+.3f}R · interest {p['swapR']:+.3f}R · after all costs {p['netR']:+.3f}R a trade "
          f"(weekly t = {p['t']:+.2f}) · halves {p['first']:+.3f} / {p['second']:+.3f}R -> {'REACHED' if ok else 'not reached'}")
    p['pass'] = bool(ok)

    res = []
    print('\n=== EVERY RULE BY ITSELF (R a trade)')
    for x in rules:
        d = judge(by_rule.get(x['id'], none), start, end)
        need = T_SHOWN if x['shown'] else T_OTHER
        d.update(id=x['id'], name=x['desc'].split(' · ')[0], shown=x['shown'], labUnseen=x['lab']['hold']['meanR'])
        near = [judge(by_rule.get(k, none), start, end)['netR'] for k in sorted(by_rule) if k.startswith(x['id'] + '~')] if x['shown'] else []
        d['neighbours'] = float(np.median(near)) if near else None
        checks = [d['n'] >= MIN_TRADES, d['netR'] > 0, d['t'] >= need, d['first'] > 0 and d['second'] > 0,
                  d['pairs'] > 0 and d['pairsUp'] / d['pairs'] >= BREADTH, not x['shown'] or (d['neighbours'] is not None and d['neighbours'] > 0)]
        d['pass'] = bool(all(checks))
        res.append(d)
        print(f"{'*' if x['shown'] else ' '} {d['name']:27s} {d['n']:5d} trades · lab's 'unseen' {d['labUnseen']:+.3f} · older years: lab's costs {d['labR']:+.3f}, "
              f"after all costs {d['netR']:+.3f} (t {d['t']:+.2f}) · halves {d['first']:+.3f} / {d['second']:+.3f} · pairs up {d['pairsUp']}/{d['pairs']}"
              + (f" · neighbours {d['neighbours']:+.3f}" if near else '') + f" · {'CANDIDATE' if d['pass'] else 'no'}")

    rnd = [x for x in json.load(open(os.path.join(folder, 'random.json'))) if x['n'] >= MIN_TRADES]
    rand = np.array([x['meanR'] for x in rnd])
    six_lab = [d['labR'] for d in res if d['shown']]
    better = float((rand >= np.mean(six_lab)).mean())
    print(f"\nfor information, the lab's costs alone: {len(rand)} random rules with {MIN_TRADES}+ trades average {rand.mean():+.3f}R (best tenth from {np.quantile(rand, 0.9):+.3f}R); "
          f"the six average {np.mean(six_lab):+.3f}R; {better * 100:.0f}% of the random rules do at least as well")
    passed = [d for d in res if d['pass']]
    up = sum(d['netR'] > 0 for d in res if d['shown'])
    comma = lambda text: re.sub(r'(\d)\.(\d)', r'\1,\2', text)
    print('\nRESULT ' + json.dumps({
        'verdict': 'pass' if ok or passed else 'fail',
        'headline': {
            'nl': comma(f"De zes beste regels van het botlab op oudere jaren ({start:%Y} tot oktober 2023): samen {p['netR']:+.3f}R per trade na alle kosten "
                        f"(t {p['t']:+.1f}, {p['n']} trades). {up} van de 6 zijn positief; {len(passed)} van de {len(rules)} bevroren regels haalt de lat."),
            'en': (f"The six best rules of the bot's lab on older years ({start:%Y} to October 2023): together {p['netR']:+.3f}R a trade after all costs "
                   f"(t {p['t']:+.1f}, {p['n']} trades). {up} of the 6 are positive; {len(passed)} of the {len(rules)} frozen rules reach the bar."),
        },
        'numbers': {'six': p, 'rules': res, 'random': {'rules': len(rand), 'mean': float(rand.mean()), 'best10': float(np.quantile(rand, 0.9)), 'asGoodAsSix': better}},
    }))


def selftest():
    utc = lambda *a: pd.DatetimeIndex([pd.Timestamp(x, tz='UTC') for x in a])
    # The broker's day ends at 17:00 in New York: 22:00 UTC in winter, 21:00 in summer. 2022-01-12 is a Wednesday.
    opened = utc('2022-01-10 12:00', '2022-01-10 21:30', '2022-01-12 12:00', '2022-01-14 20:00', '2022-07-11 20:30', '2022-07-11 21:30', '2022-01-10 12:00')
    closed = utc('2022-01-10 20:00', '2022-01-10 22:30', '2022-01-12 23:00', '2022-01-17 10:00', '2022-07-11 21:30', '2022-07-11 23:30', '2022-01-17 12:00')
    assert list(nights_between(opened, closed)) == [0, 1, 3, 1, 1, 0, 7], nights_between(opened, closed)
    # A buy and a sell of 100,000 EURUSD, risking $500: what each extra cost is in R, worked out by hand.
    prof = {'EURUSD': {'tick_weighted': 0.1, 'by_server_hour': [5.6] + [0.1] * 23}}
    rates = pd.DataFrame({'EUR': [1.0, 2.0, 9.0], 'USD': [3.0, 5.0, 9.0]}, index=pd.date_range('2021-11-01', periods=3, freq='MS', tz='UTC'))
    rows = [('buy', '2022-01-10 22:00', '2022-01-11 12:00'), ('buy', '2022-01-10 12:00', '2022-01-10 22:00'),
            ('sell', '2022-01-10 12:00', '2022-01-10 22:00'), ('sell', '2022-01-10 22:00', '2022-01-11 12:00')]
    sec = lambda x: int(pd.Timestamp(x, tz='UTC').timestamp())
    t = pd.DataFrame([{'rule': 'x', 'kind': 'rule', 'symbol': 'EURUSD', 'side': s, 'entry_t': sec(a), 'exit_t': sec(b),
                       'entry': 1.2, 'units': 100_000, 'q2u': 1.0, 'risk': 500.0, 'r': 0.5} for s, a, b in rows])
    c = add_costs(t, prof, rates)
    wide = -(5.6 - 0.6) * 0.0001 * 100_000 / 500                  # 5 pips wider than the lab's 0.6: -$50 on $500
    assert np.allclose(c['spread_r'], [wide, 0, wide, 0]) and np.isclose(wide, -0.1), list(c['spread_r'])
    # January 2022 uses the rates known at the end of November (shifted a month): EUR 2 - USD 5 = -3% a year.
    night = 1.2 * 100_000 / 365 / 500
    assert np.allclose(c['swap_r'], [0, night * (-0.03 - MARKUP), night * (0.03 - MARKUP), 0]), list(c['swap_r'])
    assert np.allclose(c['net_r'], c['r'] + c['spread_r'] + c['swap_r'])
    # Weeks: Monday to Sunday, weeks without trades count as zero, and the t-value is the plain one.
    w = pd.DataFrame({'t0': utc('2022-01-03 01:00', '2022-01-09 23:00', '2022-01-10 00:00', '2022-01-27 12:00'), 'net_r': [1.0, 2.0, -0.5, 4.0]})
    got = weeks_of(w, pd.Timestamp('2022-01-05', tz='UTC'), pd.Timestamp('2022-02-01', tz='UTC'))
    assert list(got) == [3.0, -0.5, 0.0, 4.0, 0.0], got
    assert np.isclose(t_of(got), got.mean() / got.std(ddof=1) * np.sqrt(5))
    # The halves, the pairs and the pile are counted as described.
    many = pd.concat([t.iloc[[1]]] * 60, ignore_index=True)
    many['symbol'] = ['EURUSD'] * 60
    many['entry_t'] = [sec('2015-01-05') + k * 7 * 86400 for k in range(60)]
    many['exit_t'] = many['entry_t'] + 3600
    many['r'] = [1.0] * 30 + [-1.0] * 30
    j = judge(add_costs(many, prof, rates), pd.Timestamp('2015-01-05', tz='UTC'), pd.Timestamp('2016-02-29', tz='UTC'))
    assert j['n'] == 60 and j['first'] > 0.9 and j['second'] < -0.9 and j['pairs'] == 1 and j['pairsUp'] == 0, j
    print('nights (summer and winter time, weekend, three into Thursday), spreads by hour for buys and sells, interest, weeks and halves: as worked out by hand')
    print('SELFTEST OK')


if __name__ == '__main__':
    selftest() if sys.argv[1:2] == ['--selftest'] else main(*sys.argv[1:5])
