"""
The turn of the month on stock indices: hold each index on the last trading day of the month and
the first three of the next, and nothing else. Plan and bar: README, "The turn of the month on
stock indices" (written down before this ran).

    python turn_of_month.py <markets daily> <markets spreads.json> <rates folder>

The last line printed is RESULT {...}: the verdict against the bar, for the research journal.
"""
import json
import sys

import numpy as np
import pandas as pd

from carry_daily import load_rates
from trend_all import CCY, load_markets

INDICES = ['US500', 'USTEC', 'US30', 'US2000', 'DE40', 'UK100', 'F40', 'STOXX50', 'JP225', 'HK50', 'AUS200']


def window_days(index, before=1, after=3):
    """True on the last `before` trading days of each month and the first `after` of the next."""
    s = pd.Series(np.arange(len(index)), index=index)
    month = np.asarray(index.year * 12 + index.month)
    from_start = s.groupby(month).cumcount()
    from_end = s.groupby(month).cumcount(ascending=False)
    return ((from_start < after) | (from_end < before)).to_numpy()


def tval(x):
    x = np.asarray(x, dtype=float)
    sd = x.std(ddof=1)
    return float(x.mean() / (sd / np.sqrt(len(x)))) if len(x) > 2 and sd > 0 else 0.0


def run(mk, prof, rates, before=1, after=3):
    """Per index and month (named after the month that starts in the window): the result after costs."""
    monthly, daily_in, daily_out = {}, {}, {}
    for name, d in mk.items():
        if name not in INDICES or name not in prof:
            continue
        c = d['close']
        ret = c.pct_change()
        win = window_days(c.index, before, after)
        pr = prof[name]
        at22 = pr['open_by_server_hour'][22] if pr['open_by_server_hour'][22] is not None else pr['average_spread']
        cost = (at22 + pr['slip_pips']) * pr['pip']
        markup = max(0.0, -(pr['swap_long_rate'] + pr['swap_short_rate']) / 2 * 365)
        r = rates[CCY[name]].shift(1) if CCY[name] in rates else None
        rc = (r.reindex(r.index.union(c.index)).ffill().reindex(c.index) / 100).fillna(0) if r is not None else pd.Series(0.0, index=c.index)
        nights = pd.Series(c.index, index=c.index).diff().dt.days.fillna(1).clip(upper=5)
        # A window is a run of window days; the month it belongs to is the month of its last day.
        run_id = (win != np.r_[False, win[:-1]]).cumsum()
        out = {}
        for _, idx in pd.Series(np.arange(len(c)))[win].groupby(run_id[win]):
            i0, i1 = int(idx.iloc[0]), int(idx.iloc[-1])
            if i0 == 0 or len(idx) < before + after:
                continue
            gross = c.iloc[i1] / c.iloc[i0 - 1] - 1
            fin = float(((rc.iloc[i0:i1 + 1] + markup) * nights.iloc[i0:i1 + 1] / 365).sum())
            out[c.index[i1].year * 12 + c.index[i1].month] = (gross, gross - cost / c.iloc[i0 - 1] - fin)
        monthly[name] = pd.DataFrame(out, index=['gross', 'net']).T
        daily_in[name], daily_out[name] = ret[win], ret[~win]
    return monthly, daily_in, daily_out


def main(mk_daily, mk_spreads, rates_folder):
    mk = {k: v for k, v in load_markets(mk_daily).items() if k in INDICES}
    prof = json.load(open(mk_spreads))
    until = max(d.index[-1] for d in mk.values())
    rates, _ = load_rates(rates_folder, until)
    monthly, din, dout = run(mk, prof, rates)
    names = list(monthly)
    net = pd.DataFrame({n: monthly[n]['net'] for n in names})
    gross = pd.DataFrame({n: monthly[n]['gross'] for n in names})
    basket, basket_gross = net.mean(axis=1).dropna(), gross.mean(axis=1).dropna()
    months = len(basket)
    first, second = basket.iloc[:months // 2], basket.iloc[months // 2:]
    label = lambda k: f'{(k - 1) // 12}-{(k - 1) % 12 + 1:02d}'
    print(f'{len(names)} indices ({", ".join(names)}), {months} months, {label(basket.index[0])} to {label(basket.index[-1])}')
    print(f'the four days, basket, per month: before costs {basket_gross.mean() * 100:+.3f}% (t={tval(basket_gross):+.2f}) · '
          f'after the round trip and financing {basket.mean() * 100:+.3f}% (t={tval(basket):+.2f}) · that is {basket.mean() * 1200:+.1f}% a year')
    print(f'  first half {first.mean() * 100:+.3f}% (t={tval(first):+.2f}) · second half {second.mean() * 100:+.3f}% (t={tval(second):+.2f}) · months up {int((basket > 0).sum())}/{months}')
    # The four days against the other days: the daily return of the basket on each kind of day.
    inside = pd.DataFrame(din).mean(axis=1).dropna()
    outside = pd.DataFrame(dout).mean(axis=1).dropna()
    diff = inside.mean() - outside.mean()
    diff_t = diff / np.sqrt(inside.var(ddof=1) / len(inside) + outside.var(ddof=1) / len(outside))
    print(f'mean daily move of the basket: on the four days {inside.mean() * 100:+.3f}% ({len(inside)} days) · on other days {outside.mean() * 100:+.3f}% ({len(outside)} days) · '
          f'difference {diff * 100:+.3f}% (t={diff_t:+.2f})')
    print('\n=== FOR INFORMATION ONLY')
    print('per index, after costs, per month: ' + ' · '.join(f'{n} {monthly[n]["net"].mean() * 100:+.2f}% (t={tval(monthly[n]["net"]):+.1f})' for n in names))
    for b, a in ((1, 2), (2, 3), (1, 4), (0, 3), (1, 0)):
        m2, _, _ = run(mk, prof, rates, b, a)
        bk = pd.DataFrame({n: m2[n]['net'] for n in m2}).mean(axis=1).dropna()
        print(f'  last {b} and first {a} days: {bk.mean() * 100:+.3f}% a month (t={tval(bk):+.2f})')
    ok = basket.mean() > 0 and tval(basket) >= 2.5 and first.mean() > 0 and second.mean() > 0 and diff > 0 and diff_t >= 2
    print(f'\nTHE BAR (t 2.5 after costs, both halves positive, the four days beat the others with t 2): {"REACHED" if ok else "not reached"} '
          f'(t {tval(basket):+.2f}, halves {first.mean() * 100:+.3f}% / {second.mean() * 100:+.3f}%, against other days t {diff_t:+.2f})')
    print('RESULT ' + json.dumps({
        'verdict': 'pass' if ok else 'fail',
        'headline': {
            'nl': f'Maandwissel op {len(names)} indexen: {basket.mean() * 100:+.2f}% per maand na kosten en rente (t {tval(basket):+.1f}), vóór kosten {basket_gross.mean() * 100:+.2f}%. '
                  f'De vier dagen tegen de andere dagen: t {diff_t:+.1f}. Lat {"gehaald" if ok else "niet gehaald"}.',
            'en': f'Turn of the month on {len(names)} indices: {basket.mean() * 100:+.2f}% a month after costs and financing (t {tval(basket):+.1f}), before costs {basket_gross.mean() * 100:+.2f}%. '
                  f'The four days against other days: t {diff_t:+.1f}. Bar {"reached" if ok else "not reached"}.',
        },
        'numbers': {'t': round(tval(basket), 2), 'month_net_pct': round(basket.mean() * 100, 3), 'month_gross_pct': round(basket_gross.mean() * 100, 3), 'vs_other_t': round(float(diff_t), 2), 'months': months},
    }))


if __name__ == '__main__':
    main(*sys.argv[1:4])
