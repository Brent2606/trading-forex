#!/usr/bin/env python3
"""
What large speculators hold in currency futures (the CFTC's weekly Commitments of Traders report)
as a reason to buy or sell a currency, at most one decision a week. Three rules; plan, costs and
bar are in README.md, "What the big players hold" (written down before any result was computed).

    python cot.py <cot folder> <broker daily> <spreads.json> <meta.csv> <yahoo daily> <rates folder>
    python cot.py --selftest

The last line printed is RESULT {...}: the verdict against the bar, for the research journal.
"""
import json
import os
import re
import sys

import numpy as np
import pandas as pd

from carry_daily import USD_PAIR, broker_markup, load_rates
from common import SLIP_PIPS, load_daily
from trend_daily import TARGET_VOL, VOL_DAYS

CCYS = ['EUR', 'JPY', 'GBP', 'CHF', 'CAD', 'AUD', 'NZD']
FIRST_REPORT = pd.Timestamp('2001-01-01')
START = pd.Timestamp('2004-02-01')
RECENT = pd.Timestamp('2016-01-01')
MIN_YEARS = 6
LAG_DAYS = 8                    # a report of a Tuesday is used on the Wednesday of the week after, at the earliest
MIN_SHARE = 0.9                 # of the reports a look-back needs
MIN_RANK = 5                    # currencies needed for a ranking
SHIFTS = 500
MIN_SHIFT = 52
# Reports that came out late: the date they describe -> the day they were published (CFTC announcements).
DELAYED = {pd.Timestamp(a): pd.Timestamp(b) for a, b in (
    [(d, '2013-11-08') for d in ('2013-10-01', '2013-10-08', '2013-10-15', '2013-10-22', '2013-10-29')] + [
        ('2018-12-24', '2019-02-01'), ('2018-12-31', '2019-02-05'), ('2019-01-08', '2019-02-08'), ('2019-01-15', '2019-02-12'),
        ('2019-01-22', '2019-02-15'), ('2019-01-29', '2019-02-19'), ('2019-02-05', '2019-02-22'), ('2019-02-12', '2019-02-26'),
        ('2019-02-19', '2019-03-01'), ('2019-02-26', '2019-03-05'), ('2019-03-05', '2019-03-08'),
        ('2023-01-31', '2023-02-24'), ('2023-02-07', '2023-03-03'), ('2023-02-14', '2023-03-08'), ('2023-02-21', '2023-03-10'),
        ('2023-02-28', '2023-03-14'), ('2023-03-07', '2023-03-16'), ('2023-03-14', '2023-03-21'),
        ('2025-09-30', '2025-11-19'), ('2025-10-07', '2025-11-21'), ('2025-10-14', '2025-11-25'), ('2025-10-21', '2025-12-02'),
        ('2025-10-28', '2025-12-05'), ('2025-11-04', '2025-12-09'), ('2025-11-10', '2025-12-10'), ('2025-11-18', '2025-12-12'),
        ('2025-11-25', '2025-12-15'), ('2025-12-02', '2025-12-17'), ('2025-12-09', '2025-12-19'), ('2025-12-16', '2025-12-23'),
        ('2025-12-23', '2025-12-29')])}

# Rule -> (its settings, the four neighbours of the plan)
RULES = {
    'level': ((52, 2), [(26, 2), (104, 2), (52, 1), (52, 3)]),
    'extremes': ((156, 0.9), [(104, 0.9), (208, 0.9), (156, 0.8), (156, 0.95)]),
    'change': ((13, 2), [(8, 2), (26, 2), (13, 1), (13, 3)]),
}
NAMES = {
    'level': ('het niveau volgen (gemiddelde positie van 52 weken)', 'follow the level (52-week average position)'),
    'extremes': ('tegen de uitersten in (stand binnen 3 jaar)', 'fade the extremes (place within 3 years)'),
    'change': ('de verandering volgen (13 weken)', 'follow the change (13 weeks)'),
}


# ---------------------------------------------------------------- the reports
def available_from(asof):
    """The first day a report may be used (on that day's close, or the first trading day after it)."""
    day = asof + pd.Timedelta(days=LAG_DAYS)
    late = DELAYED.get(asof)
    return day if late is None else max(day, late + pd.Timedelta(days=1))


def load_cot(folder):
    """Speculators' net position as a share of open interest: one row per report date, one column per currency."""
    out = {}
    for c in CCYS:
        d = pd.read_csv(os.path.join(folder, f'{c}.csv'))
        d.index = pd.DatetimeIndex(pd.to_datetime(d['report_date_as_yyyy_mm_dd'])).normalize()
        d = d[d.index >= FIRST_REPORT].sort_index()
        if d.index.has_duplicates or (d['open_interest_all'] <= 0).any():
            raise SystemExit(f'{c}: double report dates or no open interest')
        out[c] = (d['noncomm_positions_long_all'] - d['noncomm_positions_short_all']) / d['open_interest_all']
    frame = pd.DataFrame(out).sort_index()
    if not (frame.abs().max().max() <= 1):
        raise SystemExit('a net position is larger than the open interest')
    unknown = [f'{d:%Y-%m-%d}' for d in DELAYED if d not in frame.index]
    if unknown:
        raise SystemExit(f'late reports that are not in the files under that date: {", ".join(unknown)}')
    return frame


def rank(value, k):
    """+1 for the k highest of a row, -1 for the k lowest, 0 for the rest (and for a row with too few)."""
    v = value.to_numpy(float)
    out = np.zeros(v.shape, np.int8)
    for i, row in enumerate(v):
        ok = np.flatnonzero(np.isfinite(row))
        if len(ok) < max(MIN_RANK, 2 * k):
            continue
        order = ok[np.argsort(row[ok], kind='stable')]
        out[i, order[:k]] = -1
        out[i, order[-k:]] = 1
    return out


def signals(pos, rule, setting):
    """Per report (row) and currency: +1 buy it against the dollar, -1 sell it, 0 nothing."""
    weeks, p = setting
    window, need = f'{weeks * 7}D', int(np.ceil(MIN_SHARE * weeks))
    if rule == 'level':
        return rank(pos.rolling(window, min_periods=need).mean().where(pos.notna()), p)
    if rule == 'change':
        prior = {}
        for c in pos:
            s = pos[c].dropna()
            prior[c] = s.reindex(pos.index - pd.Timedelta(days=weeks * 7), method='ffill', tolerance=pd.Timedelta(days=14)).to_numpy() if len(s) else np.nan
        count = pos.rolling(window, min_periods=need).count()
        return rank((pos - pd.DataFrame(prior, index=pos.index)).where(count.notna()), p)
    lo, hi = pos.rolling(window, min_periods=need).min(), pos.rolling(window, min_periods=need).max()
    place = ((pos - lo) / (hi - lo).where(hi > lo)).to_numpy()
    out = np.zeros(place.shape, np.int8)
    for j in range(place.shape[1]):
        held = 0
        for i in range(place.shape[0]):
            x = place[i, j]
            if not np.isfinite(x):
                held = 0
            elif x >= p:
                held = -1
            elif x <= 1 - p:
                held = 1
            elif (held == -1 and x <= 0.5) or (held == 1 and x >= 0.5):
                held = 0
            out[i, j] = held
    return out


# ---------------------------------------------------------------- the market side
class Env:
    pass


def naive(df):
    out = df.copy()
    out.index = pd.DatetimeIndex(out.index).tz_localize(None).normalize()
    return out


def environment(daily, pos, prof, rates, markup):
    """Prices, sizes, costs and financing per trading day, and which report may be used on each day."""
    closes = {}
    for c in CCYS:
        d = daily.get(USD_PAIR[c])
        if d is not None and len(d) and (d.index[-1] - d.index[0]).days >= MIN_YEARS * 365.25:
            closes[c] = naive(d[['close']])['close']
    E = Env()
    E.ccys = [c for c in CCYS if c in closes]
    close = pd.DataFrame({c: closes[c] for c in E.ccys}).sort_index().ffill(limit=3)
    E.days = close.index
    ret = close.pct_change(fill_method=None)
    vol = (ret.rolling(VOL_DAYS).std() * np.sqrt(252)).shift(1)      # up to the day before the decision
    E.orient = np.array([1.0 if USD_PAIR[c].startswith(c) else -1.0 for c in E.ccys])
    E.ret = np.nan_to_num(ret.to_numpy())
    E.vol = vol.where(vol > 0).to_numpy()
    cost = []
    for c in E.ccys:
        pair = USD_PAIR[c]
        cost.append((prof[pair]['tick_weighted'] + prof[pair]['commission_pips'] + SLIP_PIPS) * (0.01 if pair.endswith('JPY') else 0.0001))
    E.half_cost = np.nan_to_num((pd.Series(cost, index=E.ccys) / close / 2).ffill().to_numpy())
    r = naive(rates.shift(1))
    r = r.reindex(r.index.union(E.days)).ffill().reindex(E.days) / 100
    E.rate = r.reindex(columns=E.ccys).to_numpy()
    usd = r['USD'].to_numpy()[:, None]
    E.carry = np.nan_to_num(np.where(E.orient > 0, E.rate - usd, usd - E.rate))      # interest of the pair's base minus its quote
    E.nights = pd.Series(E.days, index=E.days).diff().dt.days.fillna(1).clip(upper=5).to_numpy(float)
    E.markup = markup
    usable = pd.DatetimeIndex([available_from(a) for a in pos.index])
    if not usable.is_monotonic_increasing:
        raise SystemExit('a later report would be usable before an earlier one')
    E.row = np.searchsorted(usable.values, E.days.values, side='right') - 1           # the newest report usable on this day's close
    E.first = int(np.searchsorted(E.days.values, START.to_datetime64()))
    E.decide = np.r_[True, E.row[1:] != E.row[:-1]] & (E.row >= 0)
    E.decide[:E.first] = False
    E.decide[E.first] = E.row[E.first] >= 0
    return E


def run(E, sig, mult=1.0):
    """Daily result from START on, before costs, trading costs and financing apart. `sig` holds one row
    per report (columns E.ccys)."""
    want = sig[np.maximum(E.row, 0)].astype(float)
    n = np.isfinite(E.vol).sum(axis=1, keepdims=True)
    target = np.nan_to_num(want / E.vol) * TARGET_VOL / np.maximum(n, 1)
    at = np.maximum.accumulate(np.where(E.decide, np.arange(len(E.days)), -1))
    w = np.where(at[:, None] >= 0, target[np.maximum(at, 0)], 0.0)                    # set on that day's close
    held = np.vstack([np.zeros((1, w.shape[1])), w[:-1]])                              # carried into the next day
    pair = held * E.orient
    gross = (pair * E.ret).sum(axis=1)
    change = np.vstack([held[:1], np.abs(np.diff(held, axis=0))])
    trading = (np.abs(change) * E.half_cost * mult).sum(axis=1)
    fin = ((pair * E.carry - np.abs(pair) * E.markup * mult) * E.nights[:, None] / 365).sum(axis=1)
    a = E.first + 1
    return gross[a:], trading[a:], fin[a:], held[a:]


def total(E, sig, mult=1.0):
    g, t, f, _ = run(E, sig, mult)
    return g - t + f


def sharpe(x):
    sd = x.std(ddof=1) if len(x) > 2 else 0.0
    return float(x.mean() / sd * np.sqrt(252)) if sd > 0 else 0.0


def line(name, x):
    eq = np.cumprod(1 + x)
    drop = (eq / np.maximum.accumulate(np.r_[1.0, eq])[1:] - 1).min()
    years = len(x) / 252
    return (f'{name:<44} {years:4.1f} years · {x.mean() * 252 * 100:+5.1f}%/yr at {x.std() * np.sqrt(252) * 100:4.1f}% vol · '
            f'Sharpe {sharpe(x):+.2f} (t={sharpe(x) * np.sqrt(years):+.2f}) · worst drop {drop * 100:5.1f}%')


def carry_signal(E, reports):
    """Plain carry for comparison: the two highest interest rates against the two lowest, at the same decisions."""
    first_day = np.full(reports, -1)
    for d in np.flatnonzero(E.decide):
        first_day[E.row[d]] = d
    table = np.full((reports, len(E.ccys)), np.nan)
    ok = first_day >= 0
    table[ok] = E.rate[first_day[ok]]
    return rank(pd.DataFrame(table), 2)


def shifted(E, sig, count, rng):
    """The rule with its decisions moved to other weeks (a circle of at least a year each way): Sharpe ratios."""
    a = int(E.row[E.first])
    b = int(E.row[-1]) + 1
    block = sig[a:b]
    out = []
    for k in rng.integers(MIN_SHIFT, len(block) - MIN_SHIFT, count):
        moved = sig.copy()
        moved[a:b] = np.roll(block, int(k), axis=0)
        out.append(sharpe(total(E, moved)))
    return np.array(out)


# ---------------------------------------------------------------- the test
def judge(rule, pos, E, Y):
    setting, near = RULES[rule]
    pick = lambda env, st: signals(pos[env.ccys], rule, st)
    sig = pick(E, setting)
    g, t, f, held = run(E, sig)
    x = g - t + f
    dates = E.days[E.first + 1:]
    half = len(x) // 2
    years = len(x) / 252
    neighbours = [sharpe(total(E, pick(E, st))) for st in near]
    yahoo = total(Y, pick(Y, setting))
    stress = total(E, sig, mult=2.0)
    carry = total(E, carry_signal(E, len(pos)))
    moves = shifted(E, sig, SHIFTS, np.random.default_rng(11))
    out = {'sharpe': sharpe(x), 't': sharpe(x) * np.sqrt(years), 'peryear': x.mean() * 252 * 100, 'years': years,
           'gross': sharpe(g), 'grossPerYear': g.mean() * 252 * 100, 'trading': t.mean() * 252 * 100, 'financing': f.mean() * 252 * 100,
           'first': sharpe(x[:half]), 'second': sharpe(x[half:]), 'recent': sharpe(x[dates >= RECENT]), 'yahoo': sharpe(yahoo),
           'stress': stress.mean() * 252 * 100, 'neighbours': neighbours, 'plateau': float(np.median(neighbours)),
           'shiftsAsGood': float((moves >= sharpe(x)).mean()), 'carryLikeness': float(np.corrcoef(x, carry)[0, 1]) if x.std() > 0 and carry.std() > 0 else 0.0,
           'exposure': float(np.abs(held).sum(axis=1).mean())}
    checks = {'Sharpe 0.5': out['sharpe'] >= 0.5, 't 2.5': out['t'] >= 2.5, 'both halves': x[:half].mean() > 0 and x[half:].mean() > 0,
              'from 2016 0.3': out['recent'] >= 0.3, 'Yahoo 0.3': out['yahoo'] >= 0.3, 'doubled costs': out['stress'] > 0, 'plateau 0.25': out['plateau'] >= 0.25}
    out['checks'] = {k: bool(v) for k, v in checks.items()}
    out['pass'] = all(out['checks'].values())
    print(f'\n=== {NAMES[rule][1].upper()}  ({dates[0]:%Y-%m} to {dates[-1]:%Y-%m})')
    print(line('before costs', g))
    print(line('after spread, commission and slippage', g - t))
    print(line('after financing as well', x))
    print(line('the same on Yahoo\'s closes, seven currencies', yahoo))
    print(f"halves {out['first']:+.2f} / {out['second']:+.2f} · from 2016 {out['recent']:+.2f} · costs doubled {out['stress']:+.2f}%/yr · "
          f"neighbours {' '.join(f'{v:+.2f}' for v in neighbours)} (median {out['plateau']:+.2f})")
    print(f"for information: {out['shiftsAsGood'] * 100:.0f}% of {SHIFTS} shifted versions do at least as well · likeness to plain carry {out['carryLikeness']:+.2f} "
          f"(plain carry itself: Sharpe {sharpe(carry):+.2f}) · money in positions {out['exposure']:.2f}x the account")
    print('THE BAR: ' + ' · '.join(f'{k} {"yes" if v else "NO"}' for k, v in out['checks'].items()) + f' -> {"REACHED" if out["pass"] else "not reached"}')
    out['carrySharpe'] = sharpe(carry)
    return out


def main(cot_folder, broker_daily, spreads, meta, yahoo_daily, rates_folder):
    pos = load_cot(cot_folder)
    broker, yahoo = load_daily(broker_daily), load_daily(yahoo_daily)
    until = max(d.index[-1] for d in broker.values())
    rates, used = load_rates(rates_folder, until)
    prof = json.load(open(spreads))
    markup, _ = broker_markup(meta, {p: d['close'] for p, d in broker.items()})
    E, Y = environment(broker, pos, prof, rates, markup), environment(yahoo, pos, prof, rates, markup)
    missing = [c for c in E.ccys + ['USD'] if c not in rates]
    print(f'{len(pos)} reports from {pos.index[0]:%Y-%m-%d} to {pos.index[-1]:%Y-%m-%d} · broker closes: {", ".join(E.ccys)} to {E.days[-1]:%Y-%m-%d} · '
          f'Yahoo closes: {", ".join(Y.ccys)} · {int(E.decide.sum())} decisions · mark-up {markup * 100:.2f}% a year'
          + (f' · NO RATES FOR {", ".join(missing)}' if missing else ''))
    if missing:
        raise SystemExit('central-bank rates are missing: stopping')
    res = {rule: judge(rule, pos, E, Y) for rule in RULES}
    passed = [r for r in res if res[r]['pass']]
    nl = '; '.join(f'{NAMES[r][0]}: Sharpe {res[r]["sharpe"]:+.2f} na kosten ({res[r]["gross"]:+.2f} ervoor)' for r in res)
    en = '; '.join(f'{NAMES[r][1]}: Sharpe {res[r]["sharpe"]:+.2f} after costs ({res[r]["gross"]:+.2f} before)' for r in res)
    print('\nRESULT ' + json.dumps({
        'verdict': 'pass' if passed else 'fail',
        'headline': {'nl': re.sub(r'(\d)\.(\d)', r'\1,\2', f'COT-rapport: {len(passed)} van de 3 regels haalt de lat (Sharpe 0.5 en meer eisen). {nl}.'),
                     'en': f'COT report, {len(passed)} of 3 rules reach the bar (Sharpe 0.5 and more conditions). {en}.'},
        'numbers': res,
    }))


# ---------------------------------------------------------------- checks on the machinery itself
def selftest():
    rng = np.random.default_rng(5)
    T = pd.Timestamp

    # 1. timing: never earlier than eight days, never before the day after a late publication
    assert available_from(T('2024-03-05')) == T('2024-03-13')
    for asof, pub in DELAYED.items():
        assert available_from(asof) > pub and available_from(asof) >= asof + pd.Timedelta(days=LAG_DAYS), asof
    asofs = pd.date_range('2012-01-03', '2026-06-30', freq='W-TUE')
    asofs = pd.DatetimeIndex(sorted(set(asofs) - {T('2018-12-25'), T('2019-01-01'), T('2025-11-11')} | {T('2018-12-24'), T('2018-12-31'), T('2025-11-10')}))
    assert all(a in asofs for a in DELAYED), [a for a in DELAYED if a not in asofs]
    usable = pd.DatetimeIndex([available_from(a) for a in asofs])
    assert usable.is_monotonic_increasing
    newest = lambda day: asofs[np.searchsorted(usable.values, T(day).to_datetime64(), side='right') - 1]
    for day, expect in (('2013-11-08', '2013-09-24'), ('2013-11-11', '2013-10-29'), ('2019-01-31', '2018-12-18'), ('2019-02-04', '2018-12-24'),
                        ('2023-02-24', '2023-01-24'), ('2023-03-22', '2023-03-14'), ('2025-11-19', '2025-09-23'), ('2025-11-20', '2025-09-30'),
                        ('2025-12-30', '2025-12-16' if available_from(T('2025-12-23')) > T('2025-12-30') else '2025-12-23')):
        assert newest(day) == T(expect), (day, newest(day), expect)
    print(f'timing: {len(DELAYED)} late reports and the ordinary ones are never used too early')

    # 2. made-up reports and prices, to check the signals and the engine
    reports = pd.date_range('2001-01-02', '2014-12-30', freq='W-TUE')
    raw = np.zeros((len(reports), len(CCYS)))
    for i in range(1, len(reports)):
        raw[i] = 0.97 * raw[i - 1] + rng.normal(0, 0.05, len(CCYS))
    pos = pd.DataFrame(np.clip(raw, -0.9, 0.9), index=reports, columns=CCYS)
    pos.iloc[:200, CCYS.index('NZD')] = np.nan                       # a currency that joins later
    pos.iloc[300:330, CCYS.index('NZD')] = np.nan                    # and goes missing for a while

    # 2a. the directions of the three rules, by hand
    last = pos.iloc[:260].copy()
    last.iloc[:, :] = rng.normal(0, 0.01, last.shape)
    last['JPY'], last['AUD'], last['EUR'], last['CHF'] = 0.5, 0.4, -0.5, -0.4
    sg = dict(zip(CCYS, signals(last, 'level', (52, 2))[-1]))
    assert sg == {'EUR': -1, 'JPY': 1, 'GBP': 0, 'CHF': -1, 'CAD': 0, 'AUD': 1, 'NZD': 0}, sg
    ramp = last.copy()
    ramp.iloc[:, :] = 0.0
    ramp.iloc[-1] = [0.3, -0.3, 0.0, 0.2, 0.01, -0.2, 0.02]
    sg = dict(zip(CCYS, signals(ramp, 'change', (13, 2))[-1]))
    assert sg == {'EUR': 1, 'JPY': -1, 'GBP': 0, 'CHF': 1, 'CAD': 0, 'AUD': -1, 'NZD': 0}, sg
    wave = pd.DataFrame(np.tile(np.r_[np.linspace(-0.5, 0.5, 170), np.linspace(0.5, -0.02, 30), np.linspace(-0.02, -0.6, 60)][:, None], (1, len(CCYS))),
                        index=reports[:260], columns=CCYS)
    ext = signals(wave, 'extremes', (156, 0.9))[:, 0]
    assert ext[169] == -1 and ext[180] == -1 and ext[-1] == 1 and 0 in ext[185:215] and not ext[:140].any(), ext[135:]
    print('directions: the highest positions are bought by rule 1, risers by rule 3, extremes are faded by rule 2')

    # 2b. nothing changes when the future is cut off
    for rule, (setting, near) in RULES.items():
        for st in [setting] + near:
            full = signals(pos, rule, st)
            for cut in (190, 305, 412, 640):
                assert np.array_equal(signals(pos.iloc[:cut], rule, st), full[:cut]), (rule, st, cut)
    print('signals: the same on a history cut short, for every rule and neighbour')

    # 3. the engine: prices with the rule's own calls planted in them
    days = pd.bdate_range('2000-06-01', '2014-12-31')
    prof = {USD_PAIR[c]: {'tick_weighted': 0.8, 'commission_pips': 0.7} for c in CCYS}
    rates = pd.DataFrame({c: 1.0 + 0.5 * i for i, c in enumerate(CCYS + ['USD'])}, index=pd.date_range('2000-01-01', '2014-12-01', freq='MS', tz='UTC'))

    def market(value_returns, upto=None):
        daily = {}
        for j, c in enumerate(CCYS):
            v = np.exp(np.cumsum(value_returns[:, j]))               # dollars per unit of the currency
            px = v if USD_PAIR[c].startswith(c) else 100 / v if c == 'JPY' else 1 / v
            d = pd.DataFrame({'close': px}, index=days.tz_localize('UTC'))
            daily[USD_PAIR[c]] = d if upto is None else d.iloc[:upto]
        return daily

    noise = rng.normal(0, 0.006, (len(days), len(CCYS)))
    E0 = environment(market(noise), pos, prof, rates, 0.011)
    assert E0.ccys == CCYS and E0.days.equals(days)
    for d in range(E0.first, len(days)):
        assert available_from(pos.index[E0.row[d]]) <= days[d]
        if E0.row[d] + 1 < len(pos):
            assert available_from(pos.index[E0.row[d] + 1]) > days[d]
    for rule, (setting, _) in RULES.items():
        sig = signals(pos, rule, setting)
        called = np.vstack([np.zeros((1, len(CCYS))), sig[np.maximum(E0.row, 0)][:-1]])       # yesterday's call works today
        E1 = environment(market(noise + 0.0015 * called), pos, prof, rates, 0.011)
        found = sharpe(run(E1, sig)[0])
        none = sharpe(run(E0, sig)[0])
        wrong = sharpe(run(E1, -sig)[0])
        assert found > 2 and wrong < -2 and abs(none) < 1.2, (rule, found, none, wrong)
        for j, c in enumerate(CCYS):                                 # each currency by itself: the right way round?
            one = np.zeros_like(sig)
            one[:, j] = sig[:, j]
            if np.any(one):
                assert run(E1, one)[0].mean() > 0, (rule, c)
        print(f'planted effect, {rule}: Sharpe {found:+.1f} before costs (turned round {wrong:+.1f}, nothing planted {none:+.1f}), right in every currency')

    # 4. the engine against a calculation that walks the days one by one
    worst = 0.0
    for rule, (setting, _) in RULES.items():
        sig = signals(pos, rule, setting)
        for mult in (1.0, 2.0):
            g, t, f, held = run(E0, sig, mult)
            w, seen = np.zeros(len(CCYS)), None
            for d in range(E0.first, len(days)):
                if d > E0.first:
                    k = d - E0.first - 1
                    sg_, st_, sf_ = 0.0, 0.0, 0.0
                    for j, c in enumerate(CCYS):
                        base_is_ccy = USD_PAIR[c].startswith(c)
                        in_pair = w[j] if base_is_ccy else -w[j]
                        sg_ += in_pair * E0.ret[d, j]
                        st_ += abs(w[j] - before[j]) * E0.half_cost[d, j] * mult
                        i_c, i_usd = 1.0 + 0.5 * CCYS.index(c), 1.0 + 0.5 * len(CCYS)
                        interest = (i_c - i_usd if base_is_ccy else i_usd - i_c) / 100
                        sf_ += (in_pair * interest - abs(in_pair) * 0.011 * mult) * min(5, (days[d] - days[d - 1]).days) / 365
                    worst = max(worst, abs(g[k] - sg_), abs(t[k] - st_), abs(f[k] - sf_))
                before = w.copy()
                report = max(i for i in range(E0.row[d] + 1))
                if report != seen:
                    seen = report
                    n = np.isfinite(E0.vol[d]).sum()
                    w = np.array([sig[report, j] / E0.vol[d, j] * 0.10 / n for j in range(len(CCYS))])
    assert worst < 1e-12, worst
    print(f'engine against a day-by-day calculation (result, costs, financing): largest difference {worst:.1e}')

    # 5. sizes and decisions do not change when the future is cut off
    cut = 3000
    E2 = environment(market(noise, cut), pos[pos.index < days[cut - 1]], prof, rates, 0.011)
    for rule, (setting, _) in RULES.items():
        a = total(E0, signals(pos, rule, setting))
        b = total(E2, signals(pos[pos.index < days[cut - 1]], rule, setting))
        assert np.allclose(a[:len(b)], b, atol=1e-15), rule
    print('results: the same on prices and reports cut short')

    # 6. the yardsticks run
    sig = signals(pos, 'level', (52, 2))
    moved = shifted(E0, sig, 20, rng)
    c = carry_signal(E0, len(pos))
    row = int(E0.row[E0.first + 500])
    assert len(moved) == 20 and dict(zip(CCYS, c[row])) == {'EUR': -1, 'JPY': -1, 'GBP': 0, 'CHF': 0, 'CAD': 0, 'AUD': 1, 'NZD': 1}
    print('yardsticks: shifted decisions and plain carry work')
    print('SELFTEST OK')


if __name__ == '__main__':
    selftest() if sys.argv[1:2] == ['--selftest'] else main(*sys.argv[1:7])
