"""
Trend following across all markets: 16 currency pairs, gold, silver and ten stock indices, on the
broker's daily closes, with trading costs and financing. Plan and bar: README, "Trend following
across all markets" (written down before this ran).

    python trend_all.py <fx daily> <fx spreads.json> <fx meta.csv> <markets daily> <markets spreads.json> <rates folder>

The last line printed is RESULT {...}: the verdict against the bar, for the research journal.
"""
import json
import os
import sys

import numpy as np
import pandas as pd

from carry_daily import AREA, broker_markup, load_rates
from common import PAIRS, SLIP_PIPS, load_daily
from trend_daily import LOOKBACKS, TARGET_VOL, VOL_DAYS, stats

MIN_YEARS = 6
MIN_MARKETS = 10
# The currency whose central-bank rate a market is financed at (Hong Kong's dollar is pegged to the US dollar).
CCY = {'XAUUSD': 'USD', 'XAGUSD': 'USD', 'US500': 'USD', 'USTEC': 'USD', 'US30': 'USD', 'US2000': 'USD', 'HK50': 'USD',
       'DE40': 'EUR', 'F40': 'EUR', 'STOXX50': 'EUR', 'UK100': 'GBP', 'JP225': 'JPY', 'AUS200': 'AUD'}
LEFT_OUT = {'XTIUSD', 'XBRUSD'}


def load_markets(folder):
    out = {}
    for name in CCY:
        path = os.path.join(folder, f'{name}_D1.csv')
        if not os.path.exists(path):
            continue
        d = pd.read_csv(path)
        d.index = pd.DatetimeIndex(pd.to_datetime(d['time'], unit='s', utc=True)).normalize()
        d = d[~d.index.duplicated(keep='last')].sort_index()
        d = d[d.index.dayofweek < 5]
        if (d.index[-1] - d.index[0]).days >= MIN_YEARS * 365.25:
            out[name] = d[['open', 'high', 'low', 'close']].astype(float)
    return out


def build(fx, mk, fx_prof, mk_prof, rates, fx_markup, lookbacks, only=None):
    """Daily returns of the portfolio before costs, after trading costs, and after financing as well."""
    closes, cost, kind = {}, {}, {}
    for p, d in fx.items():
        if p in fx_prof:
            closes[p] = d['close']
            pp = 0.01 if p.endswith('JPY') else 0.0001
            cost[p] = (fx_prof[p]['tick_weighted'] + fx_prof[p]['commission_pips'] + SLIP_PIPS) * pp
            kind[p] = 'fx'
    for m, d in mk.items():
        if m in mk_prof and m not in LEFT_OUT:
            closes[m] = d['close']
            pr = mk_prof[m]
            cost[m] = (pr['average_spread'] + pr['commission_pips'] + pr['slip_pips']) * pr['pip']
            kind[m] = 'market'
    names = [n for n in closes if only is None or kind[n] in only or n in only]
    close = pd.DataFrame({n: closes[n] for n in names}).sort_index().ffill(limit=3)
    ret = close.pct_change()
    vol = ret.rolling(VOL_DAYS).std() * np.sqrt(252)
    sig = sum(np.sign(close / close.shift(k) - 1) for k in lookbacks) / len(lookbacks)
    raw = (sig / vol).replace([np.inf, -np.inf], np.nan)
    w = raw.div(raw.notna().sum(axis=1), axis=0) * TARGET_VOL
    w = w.iloc[::5].reindex(w.index).ffill().shift(1)          # weekly, decided on yesterday's close
    gross = (w * ret).sum(axis=1)
    trading = (w.diff().abs() * (pd.Series(cost) / close) / 2).sum(axis=1)
    # Financing per calendar night, from central-bank rates (% a year, the value at the end of last month).
    r = rates.shift(1)
    r = r.reindex(r.index.union(close.index)).ffill().reindex(close.index) / 100
    nights = pd.Series(close.index, index=close.index).diff().dt.days.fillna(1).clip(upper=5)
    fin = pd.Series(0.0, index=close.index)
    for n in names:
        if kind[n] == 'fx':
            base, quote = n[:3], n[3:]
            if base not in r or quote not in r:
                continue
            carry = (r[base] - r[quote]).fillna(0)
            fin += (w[n].fillna(0) * carry - w[n].abs().fillna(0) * fx_markup) * nights / 365
        else:
            rc = r[CCY[n]].fillna(0) if CCY[n] in r else 0.0
            m = max(0.0, -(mk_prof[n]['swap_long_rate'] + mk_prof[n]['swap_short_rate']) / 2 * 365)
            fin += (-w[n].fillna(0) * rc - w[n].abs().fillna(0) * m) * nights / 365
    valid = w.notna().sum(axis=1) >= min(MIN_MARKETS, max(3, len(names) // 2))
    return gross[valid], (gross - trading)[valid], (gross - trading + fin)[valid], w[valid], names


def sharpe(x):
    x = x.dropna()
    sd = x.std()
    return float(x.mean() / sd * np.sqrt(252)) if sd > 0 else 0.0


def main(fx_daily, fx_spreads, fx_meta, mk_daily, mk_spreads, rates_folder):
    fx = {p: d for p, d in load_daily(fx_daily).items() if p in PAIRS and (d.index[-1] - d.index[0]).days >= MIN_YEARS * 365.25}
    mk = load_markets(mk_daily)
    fx_prof, mk_prof = json.load(open(fx_spreads)), json.load(open(mk_spreads))
    until = max(d.index[-1] for d in list(fx.values()) + list(mk.values()))
    rates, used = load_rates(rates_folder, until)
    fx_markup, _ = broker_markup(fx_meta, {p: d['close'] for p, d in fx.items()})
    print(f'{len(fx)} currency pairs, {len([m for m in mk if m not in LEFT_OUT])} other markets ({", ".join(m for m in mk if m not in LEFT_OUT)}) · '
          f'central-bank rates for {", ".join(used)} · the broker\'s mark-up on currency financing {fx_markup * 100:.2f}% a year')
    print('The broker\'s mark-up on the other markets, read from its swap today (and the rate that swap implies, next to the central bank\'s):')
    for m in mk:
        if m in LEFT_OUT or m not in mk_prof:
            continue
        lo, sh = mk_prof[m]['swap_long_rate'] * 365 * 100, mk_prof[m]['swap_short_rate'] * 365 * 100
        cb = rates[CCY[m]].dropna().iloc[-1] if CCY[m] in rates else float('nan')
        print(f'  {m:<8} buyer {lo:+.1f}%, seller {sh:+.1f}% a year · mark-up {-(lo + sh) / 2:.1f}% · implied rate {(sh - lo) / 2:.1f}% (central bank {cb:.2f}%)')

    gross, net, full, w, names = build(fx, mk, fx_prof, mk_prof, rates, fx_markup, LOOKBACKS)
    print(f'\n=== ALL {len(names)} MARKETS, 1+3+12 MONTH TREND, {full.index[0]:%Y-%m} to {full.index[-1]:%Y-%m}')
    print(stats('before costs', gross))
    print(stats('after spread, commission and slippage', net))
    print(stats('after financing as well', full))
    print(f'average money in positions: {w.abs().sum(axis=1).mean():.2f}x the account')
    half = full.index[len(full) // 2]
    first, second, late = full[full.index < half], full[full.index >= half], full[full.index.year >= 2013]
    print(stats(f'  first half (to {half:%Y-%m})', first))
    print(stats(f'  second half', second))
    print(stats('  from 2013 (every group present)', late))
    print('\n=== FOR INFORMATION ONLY (after all costs)')
    for label, only in (('currency pairs only', {'fx'}), ('metals and indices only', {'market'})):
        print(stats(f'  {label}', build(fx, mk, fx_prof, mk_prof, rates, fx_markup, LOOKBACKS, only)[2]))
    for k in (21, 63, 126, 252):
        print(stats(f'  only the past {k} days', build(fx, mk, fx_prof, mk_prof, rates, fx_markup, [k])[2]))
    print('  per period: ' + ' · '.join(f'{a}-{str(b)[2:]} {sharpe(full[(full.index.year >= a) & (full.index.year <= b)]):+.2f}'
                                         for a, b in ((2004, 2008), (2009, 2013), (2014, 2018), (2019, 2022), (2023, 2026)) if ((full.index.year >= a) & (full.index.year <= b)).sum() > 200))

    years = len(full) / 252
    s, t = sharpe(full), sharpe(full) * np.sqrt(years)
    ok = s >= 0.5 and t >= 2.5 and first.mean() > 0 and second.mean() > 0 and sharpe(late) >= 0.3
    print(f'\nTHE BAR (Sharpe 0.5, t 2.5, both halves positive, 0.3 from 2013): {"REACHED" if ok else "not reached"} '
          f'(Sharpe {s:+.2f}, t {t:+.2f}, halves {sharpe(first):+.2f} / {sharpe(second):+.2f}, from 2013 {sharpe(late):+.2f})')
    ann = full.mean() * 252 * 100
    print('RESULT ' + json.dumps({
        'verdict': 'pass' if ok else 'fail',
        'headline': {
            'nl': f'Trend volgen over {len(names)} markten: Sharpe {s:+.2f} na alle kosten ({ann:+.1f}% per jaar over {years:.0f} jaar). Vóór kosten {sharpe(gross):+.2f}. Lat (0,5) {"gehaald" if ok else "niet gehaald"}.',
            'en': f'Trend following across {len(names)} markets: Sharpe {s:+.2f} after all costs ({ann:+.1f}% a year over {years:.0f} years). Before costs {sharpe(gross):+.2f}. Bar (0.5) {"reached" if ok else "not reached"}.',
        },
        'numbers': {'sharpe': round(s, 2), 't': round(t, 2), 'gross': round(sharpe(gross), 2), 'after2013': round(sharpe(late), 2), 'markets': len(names), 'years': round(years, 1)},
    }))


if __name__ == '__main__':
    main(*sys.argv[1:7])
