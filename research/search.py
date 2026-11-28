#!/usr/bin/env python3
"""
The standing search: simple trading rules, tried one after another around the clock on the
broker's hourly bars. Every rule goes through three sieves on three separate stretches of
history; what a rule would have to show, and how many rules pass each sieve by luck alone, was
written down in README.md ("The standing search") before the first run on real prices.

    python search.py <fx hourly> <fx spreads.json> <markets hourly> <markets spreads.json> <rates folder>
                     [--state search-state.json] [--minutes 15] [--placebo SEED] [--free] [--only N]
    python search.py --selftest

It works through a fixed list (level A: one signal; B: two signals that agree; C: three) and
keeps its place in the state file, so it can be stopped and started at any moment.

--placebo SEED  the same bars with the direction of every bar flipped at random: no rule can
                know anything there, so whatever passes, passes by luck. --free leaves the costs
                out (to check that luck passes as often as the normal curve says).
--only N        stop after N signals of the current level (for the placebo runs).
"""
import argparse
import csv
import glob
import itertools
import json
import math
import os
import random
import sys
import time

import numpy as np
import pandas as pd

from common import COMMISSION_PIPS, GROUP, HOME, SLIP_PIPS, server_days, server_hours

# ---------------------------------------------------------------- the plan, as constants
S_END = pd.Timestamp('2020-01-01')       # the search stretch ends here
C_END = pd.Timestamp('2023-01-01')       # the check stretch ends here; the final stretch follows
MIN_YEARS = 6                            # markets with less hourly history are left out
TARGET = 0.01                            # every market is sized to a daily swing of 1%
VOL_DAYS = 60
MARKUP = 0.0104                          # the broker's cut on currency financing, per year (as in patterns.py)
FX_BLOCKED = (23, 0, 1, 2)               # no dealing at the open of these hours on the broker's clock (the rollover)
FX_HOME = (9, 19)                        # London and New York
# Per level: the t-value a rule needs on the search, the check and the final stretch.
LEVELS = {'A': (3.0, 2.5, 2.5), 'B': (3.5, 3.0, 2.5), 'C': (4.0, 3.0, 3.0)}
MIN_TRADES = (100, 30, 30)               # round trips per market on each stretch, or the rule is not judged
SEED = 20261128
LEADERS = ('US500', 'XAUUSD', 'EURUSD', 'USDJPY', 'DE40', 'XTIUSD')
GROUPS = ('fx', 'index', 'metal_oil', 'all')

DIRS = (1, -1)                           # follow the signal, or do the opposite
TRENDS = (0, 1, 2)                       # no filter / only with the 480-hour trend / only against it
SIDES = (0, 1, 2)                        # both ways / buys only / sells only
WINDOWS = (0, 1, 2, 3, 4, 5)             # always / Asia / Europe / US / the market's home session / outside it
VOLS = (0, 1, 2)                         # any day / only after restless days / only after calm days
WEEKDAYS = (0, 1, 2, 3, 4, 5)            # any day / Monday .. Friday


def chance(t):
    """How often a rule that knows nothing reaches this t-value (one-sided normal)."""
    return 0.5 * math.erfc(t / math.sqrt(2))


# ---------------------------------------------------------------- data
class Market:
    pass


def load_frames(fx_folder, mk_folder):
    out = {}
    for folder, is_fx in ((fx_folder, True), (mk_folder, False)):
        for f in sorted(glob.glob(os.path.join(folder, '*_H1_real.csv'))):
            sym = os.path.basename(f)[:-len('_H1_real.csv')]
            df = pd.read_csv(f, usecols=['time', 'open', 'high', 'low', 'close'])
            df = df.drop_duplicates('time').sort_values('time')
            t = pd.to_datetime(df['time'], unit='s', utc=True)
            keep = ~((t.dt.dayofweek == 5) | ((t.dt.dayofweek == 6) & (t.dt.hour < 21)))
            df = df[keep.to_numpy()]
            if len(df) < 1000 or (df['time'].iloc[-1] - df['time'].iloc[0]) < MIN_YEARS * 365.25 * 86400:
                continue
            out[sym] = ('fx' if is_fx else GROUP.get(sym, 'index'), df.reset_index(drop=True))
    return out


def placebo(df, rng):
    """The same bars with the direction of each one flipped at random (highs and lows swap with it):
    the swings and the clock stay, anything a rule could know about direction is gone."""
    o, h, l, c = (df[x].to_numpy(float) for x in ('open', 'high', 'low', 'close'))
    n = len(o)
    up, dn, cl = np.log(h / o), np.log(l / o), np.log(c / o)
    gap = np.r_[np.log(o[1:] / c[:-1]), 0.0]
    s = rng.choice([-1.0, 1.0], n)
    up2, dn2 = np.where(s > 0, up, -dn), np.where(s > 0, dn, -up)
    step = s * (cl + gap)
    lo = np.log(o[0]) + np.r_[0.0, np.cumsum(step[:-1])]
    out = df.copy()
    out['open'] = np.exp(lo)
    out['high'] = np.exp(lo + up2)
    out['low'] = np.exp(lo + dn2)
    out['close'] = np.exp(lo + s * cl)
    return out


def prepare(sym, kind, df, prof, rates, free=False):
    """Everything about one market the search needs, bar by bar."""
    M = Market()
    M.sym, M.kind = sym, kind
    tsec = df['time'].to_numpy(np.int64)
    idx = pd.DatetimeIndex(pd.to_datetime(tsec, unit='s', utc=True))
    o, h, l, c = (df[x].to_numpy(float) for x in ('open', 'high', 'low', 'close'))
    n = len(o)
    srv = server_hours(idx).astype(np.int8)
    day = server_days(idx)
    day_id, days = pd.factorize(day)
    days = pd.DatetimeIndex(days)
    first = np.r_[True, day_id[1:] != day_id[:-1]]
    starts = np.flatnonzero(first)
    last = np.r_[starts[1:] - 1, n - 1]
    D = len(starts)
    dow_day = days.dayofweek.to_numpy()
    M.n, M.D, M.tsec, M.o, M.h, M.l, M.c, M.srv = n, D, tsec, o, h, l, c, srv
    M.day_id, M.days, M.starts, M.last, M.dow_day = day_id, days, starts, last, dow_day

    # ---- size: the same daily swing for every market, from the 60 days before (never from the day itself)
    dclose = c[last]
    dret = pd.Series(np.r_[np.nan, dclose[1:] / dclose[:-1] - 1])
    sig60 = dret.rolling(VOL_DAYS, min_periods=40).std().shift(1)
    sig5 = dret.rolling(5, min_periods=5).std().shift(1)
    floor = sig60.expanding(min_periods=1).median() * 0.25
    wday = (TARGET / np.maximum(sig60, floor)).fillna(0.0).to_numpy()
    M.dclose, M.wday = dclose, wday
    w = wday[day_id]
    restless = (sig5 > sig60).fillna(False).to_numpy()
    known = (sig5.notna() & sig60.notna()).to_numpy()

    # ---- the three stretches
    M.dS = int(np.searchsorted(days.values, S_END.to_datetime64()))
    M.dC = int(np.searchsorted(days.values, C_END.to_datetime64()))
    M.nS = int(starts[M.dS]) if M.dS < D else n
    M.d0 = int(np.argmax(wday > 0)) if (wday > 0).any() else D        # the first day that counts
    per_day = np.where(np.arange(D) < M.dS, 0, np.where(np.arange(D) < M.dC, 1, 2))

    # ---- what a bar pays: open to next open, sized. Next to it what simply holding the market earned
    #      per bar on that stretch (the drift): a rule must make money, and also more than the drift
    #      its position explains (a buy-only rule in a rising market is no skill).
    fwd = np.r_[o[1:] / o[:-1] - 1, c[-1] / o[-1] - 1]
    xw = w * fwd
    per_bar = per_day[day_id]
    mw = np.zeros(n)
    for p in (0, 1, 2):
        sel = (per_bar == p) & (w > 0)
        if sel.any():
            mw[sel] = xw[sel].mean()
    M.xw = xw.astype(np.float32)
    M.mw = mw.astype(np.float32)

    # ---- costs. Bars are bid prices: a buy pays the whole spread of that moment, a sell none;
    #      commission and slippage are split over the two ends.
    pipv = prof.get('pip', 0.01 if sym.endswith('JPY') else 0.0001)
    if kind == 'fx':
        by = np.array([prof['tick_weighted'] if v is None else v for v in prof['by_server_hour']], float)
        spread = by[srv] * pipv
        slip = SLIP_PIPS * pipv
        other = prof.get('commission_pips', COMMISSION_PIPS) * pipv + slip
        can = ~np.isin(srv, FX_BLOCKED)
    else:
        at_open = np.array([np.nan if v is None else v for v in prof['open_by_server_hour']], float)
        spread = at_open[srv] * pipv
        slip = prof.get('slip_pips', 0.0) * pipv
        other = prof.get('commission_pips', 0.0) * pipv + slip
        contiguous = np.r_[False, np.diff(tsec) == 3600]
        last_bar = np.r_[first[1:], True]
        # No dealing where the spread on the hour was never measured, on the first bar after a break
        # or on the last bar of the day.
        can = np.isfinite(spread) & contiguous & ~last_bar
        spread = np.nan_to_num(spread)
    can &= w > 0
    can[0] = False
    scale = 0.0 if free else 1.0
    M.buyw = (scale * spread / o * w).astype(np.float32)
    M.sidew = (scale * 0.5 * other / o * w).astype(np.float32)
    M.buyw2 = (scale * 2 * spread / o * w).astype(np.float32)                 # the stress test: spread and slippage doubled
    M.sidew2 = (scale * 0.5 * (other + slip) / o * w).astype(np.float32)
    M.can = can
    M.gidx = None if can[1:].all() else np.maximum.accumulate(np.where(can, np.arange(n), 0))

    # ---- financing, booked on the first bar of a day for the position held over the night before
    if kind == 'fx':
        nights = np.where(dow_day == 3, 3, 1).astype(float)      # the night into Thursday counts three times
        diff = np.zeros(D)
        base, quote = sym[:3], sym[3:]
        if rates is not None and base in rates and quote in rates:
            m = rates[[base, quote]].shift(1)
            at = idx[starts]
            r = m.reindex(m.index.union(at)).ffill().reindex(at) / 100
            diff = (r[base] - r[quote]).fillna(0).to_numpy()
        fin_l = nights * (diff - MARKUP) / 365
        fin_s = nights * (-diff - MARKUP) / 365
    else:
        prev_dow = np.r_[0, dow_day[:-1]]
        nights = np.where(prev_dow == prof.get('swap_3day', 4), 3, 1).astype(float)
        cal = np.r_[0.0, np.diff(days.values).astype('timedelta64[D]').astype(float)]
        fin_l = nights * float(np.nan_to_num(prof.get('swap_long_rate', 0.0)))
        fin_s = nights * float(np.nan_to_num(prof.get('swap_short_rate', 0.0))) - cal * prof.get('dividend_yield', 0.0) / 365
    fin_l[0] = fin_s[0] = 0.0
    M.finl = (scale * fin_l * wday).astype(np.float32)
    M.fins = (scale * fin_s * wday).astype(np.float32)
    M.prev = np.maximum(starts - 1, 0)

    # ---- the filters a rule can carry, per bar (all known before the bar opens)
    home = HOME.get(sym, FX_HOME)
    in_home = (srv >= home[0]) & (srv <= home[1])
    M.windows = [None, (srv >= 2) & (srv < 9), (srv >= 9) & (srv < 17), (srv >= 15) & (srv < 23), in_home, ~in_home]
    M.vols = [None, (restless & known)[day_id], (~restless & known)[day_id]]
    M.weekdays = [None] + [(dow_day == k)[day_id] for k in range(5)]
    M.home = home
    M.cache = {}
    return M


def finish(markets):
    """Puts every market on one calendar, and cuts the arrays the search stretch needs."""
    all_days = np.unique(np.concatenate([M.days.values for M in markets.values()]))
    gS = int(np.searchsorted(all_days, S_END.to_datetime64()))
    gC = int(np.searchsorted(all_days, C_END.to_datetime64()))
    members = {'fx': [], 'index': [], 'metal_oil': [], 'all': []}
    for sym, M in markets.items():
        M.gmap = np.searchsorted(all_days, M.days.values)
        nS = M.nS
        M.xwS, M.buywS, M.sidewS = M.xw[:nS], M.buyw[:nS], M.sidew[:nS]
        M.gidxS = None if M.gidx is None else M.gidx[:nS]
        M.startsS, M.prevS = M.starts[:M.dS], M.prev[:M.dS]
        M.finlS, M.finsS = M.finl[:M.dS], M.fins[:M.dS]
        # The 108 combinations of session, restlessness and weekday, cut to the search stretch.
        M.maskS = {}
        for wi, vi, di in itertools.product(WINDOWS, VOLS, WEEKDAYS):
            parts = [x for x in (M.windows[wi], M.vols[vi], M.weekdays[di]) if x is not None]
            if parts:
                m = parts[0][:nS].copy()
                for x in parts[1:]:
                    m &= x[:nS]
                M.maskS[(wi, vi, di)] = m
        g = 'fx' if M.kind == 'fx' else 'index' if M.kind == 'index' else 'metal_oil'
        members[g].append(sym)
        members['all'].append(sym)
    G = Market()
    G.days, G.gS, G.gC, G.members = all_days, gS, gC, members
    G.count = {}
    for g, syms in members.items():
        cnt = np.zeros(len(all_days))
        for sym in syms:
            M = markets[sym]
            cnt[M.gmap[M.d0:]] += 1
        G.count[g] = cnt
    return G


# ---------------------------------------------------------------- signals
# A signal says, at the close of bar i, which way to stand during bar i + 1: +1, -1 or 0.
def _sign8(x):
    return np.sign(np.nan_to_num(x)).astype(np.int8)


def _ffill(ev):
    """The last event so far (NaN = no event), 0 before the first."""
    idx = np.where(np.isnan(ev), 0, np.arange(len(ev)))
    np.maximum.accumulate(idx, out=idx)
    out = ev[idx]
    out[np.isnan(out)] = 0
    return out.astype(np.int8)


def _sma(M, n):
    key = ('sma', n)
    if key not in M.cache:
        M.cache[key] = pd.Series(M.c).rolling(n).mean().to_numpy()
    return M.cache[key]


def _sd(M, n):
    key = ('sd', n)
    if key not in M.cache:
        M.cache[key] = pd.Series(M.c).rolling(n).std().to_numpy()
    return M.cache[key]


def _band(M, n):
    key = ('band', n)
    if key not in M.cache:
        M.cache[key] = (pd.Series(M.h).rolling(n).max().shift(1).to_numpy(), pd.Series(M.l).rolling(n).min().shift(1).to_numpy())
    return M.cache[key]


def _rsi(M, n):
    key = ('rsi', n)
    if key not in M.cache:
        d = pd.Series(M.c).diff()
        up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False, min_periods=n).mean()
        dn = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False, min_periods=n).mean()
        M.cache[key] = (100 - 100 / (1 + up / dn.replace(0, np.nan))).to_numpy()
    return M.cache[key]


def _next(per_bar_value):
    """A value that belongs to bar i, moved to where it is decided: the close of bar i - 1."""
    out = np.zeros(len(per_bar_value), np.int8)
    out[:-1] = per_bar_value[1:]
    return out


# ---------------------------------------------------------------- candlestick patterns (candles.py; plan in README)
CDL_NAMES = ('pin', 'hang', 'engulf', 'pierce', 'star', 'three', 'harami', 'doji', 'marubozu', 'tweezer')
CDL_TF = ('H1', 'H4', 'D1')
CDL_NL = {'pin': 'hamer / vallende ster', 'hang': 'omgekeerde hamer / hangende man', 'engulf': 'engulfing', 'pierce': 'piercing line / dark cloud cover',
          'star': 'morning / evening star', 'three': 'drie witte soldaten / drie zwarte kraaien', 'harami': 'harami', 'doji': 'doji na een trend',
          'marubozu': 'marubozu', 'tweezer': 'tweezer bodem / top'}
CDL_EN = {'pin': 'hammer / shooting star', 'hang': 'inverted hammer / hanging man', 'engulf': 'engulfing', 'pierce': 'piercing line / dark cloud cover',
          'star': 'morning / evening star', 'three': 'three white soldiers / black crows', 'harami': 'harami', 'doji': 'doji after a trend',
          'marubozu': 'marubozu', 'tweezer': 'tweezer bottom / top'}


def candles_of(M, tf):
    """The market's candles on a timeframe, built from its hourly bars on the broker's clock (4-hour
    candles start at 00, 04, ... of the broker's day; a day candle is the broker's trading day), and
    for each the index of the hourly bar it ends with."""
    key = ('agg', tf)
    if key not in M.cache:
        if tf == 'H1':
            ends = np.arange(M.n)
            M.cache[key] = (M.o, M.h, M.l, M.c, ends)
        else:
            k = M.day_id.astype(np.int64) * 6 + (M.srv.astype(np.int64) // 4 if tf == 'H4' else 0)
            starts = np.flatnonzero(np.r_[True, k[1:] != k[:-1]])
            ends = np.r_[starts[1:] - 1, M.n - 1]
            M.cache[key] = (M.o[starts], np.maximum.reduceat(M.h, starts), np.minimum.reduceat(M.l, starts), M.c[ends], ends)
    return M.cache[key]


def candle_atr(h, l, c, n=14):
    pc = np.r_[np.nan, c[:-1]]
    tr = np.fmax(h - l, np.fmax(np.abs(h - pc), np.abs(l - pc)))
    return pd.Series(tr).ewm(alpha=1 / n, adjust=False, min_periods=n).mean().to_numpy()


def patterns(o, h, l, c, which):
    """Per candle: +1 where the bullish form of the pattern closes, -1 where the bearish form does.
    Textbook shapes; 'a fall before' means the previous close was below its 10-candle average."""
    n = len(o)
    a = candle_atr(h, l, c)
    b = c - o
    ab = np.abs(b)
    r = h - l
    uw = h - np.maximum(o, c)
    lw = np.minimum(o, c) - l
    sma = pd.Series(c).rolling(10).mean().to_numpy()

    def sh(x, k):
        return np.r_[np.full(k, np.nan), x[:-k]]

    down = sh(c, 1) < sh(sma, 1)
    up = sh(c, 1) > sh(sma, 1)
    ok = r >= 0.5 * a
    o1, c1, b1, a1, h1, l1 = sh(o, 1), sh(c, 1), sh(b, 1), sh(a, 1), sh(h, 1), sh(l, 1)
    out = np.zeros(n, np.int8)
    bull = bear = np.zeros(n, bool)
    with np.errstate(invalid='ignore'):
        if which == 'pin':            # hammer after a fall, shooting star after a rise
            bull = ok & down & (lw >= 2 * ab) & (uw <= 0.15 * r)
            bear = ok & up & (uw >= 2 * ab) & (lw <= 0.15 * r)
        elif which == 'hang':         # inverted hammer after a fall, hanging man after a rise
            bull = ok & down & (uw >= 2 * ab) & (lw <= 0.15 * r)
            bear = ok & up & (lw >= 2 * ab) & (uw <= 0.15 * r)
        elif which == 'engulf':
            bull = ok & down & (b1 < 0) & (b > 0) & (o <= c1) & (c >= o1) & (ab > np.abs(b1))
            bear = ok & up & (b1 > 0) & (b < 0) & (o >= c1) & (c <= o1) & (ab > np.abs(b1))
        elif which == 'pierce':       # piercing line / dark cloud cover
            long1 = np.abs(b1) >= 0.6 * a1
            mid1 = (o1 + c1) / 2
            bull = down & long1 & (b1 < 0) & (b > 0) & (o <= c1) & (c > mid1) & (c < o1)
            bear = up & long1 & (b1 > 0) & (b < 0) & (o >= c1) & (c < mid1) & (c > o1)
        elif which == 'star':         # morning / evening star
            o2, c2, b2, a2 = sh(o, 2), sh(c, 2), sh(b, 2), sh(a, 2)
            small = np.abs(b1) <= 0.25 * a1
            fell, rose = sh(c, 3) < sh(sma, 3), sh(c, 3) > sh(sma, 3)
            bull = fell & (b2 < 0) & (np.abs(b2) >= 0.6 * a2) & small & (b > 0) & (c > (o2 + c2) / 2)
            bear = rose & (b2 > 0) & (np.abs(b2) >= 0.6 * a2) & small & (b < 0) & (c < (o2 + c2) / 2)
        elif which == 'three':        # three white soldiers / three black crows
            strong = ab >= 0.4 * a
            all_up = (b > 0) & (sh(b, 1) > 0) & (sh(b, 2) > 0) & strong & sh(strong, 1).astype(bool) & sh(strong, 2).astype(bool)
            all_dn = (b < 0) & (sh(b, 1) < 0) & (sh(b, 2) < 0) & strong & sh(strong, 1).astype(bool) & sh(strong, 2).astype(bool)
            bull = all_up & (c > c1) & (c1 > sh(c, 2)) & (uw <= 0.3 * ab)
            bear = all_dn & (c < c1) & (c1 < sh(c, 2)) & (lw <= 0.3 * ab)
        elif which == 'harami':
            long1 = np.abs(b1) >= 0.6 * a1
            inside = (np.maximum(o, c) <= np.maximum(o1, c1)) & (np.minimum(o, c) >= np.minimum(o1, c1)) & (ab <= 0.5 * np.abs(b1))
            bull = down & long1 & (b1 < 0) & (b > 0) & inside
            bear = up & long1 & (b1 > 0) & (b < 0) & inside
        elif which == 'doji':         # indecision after a move: expect it to turn
            d = ok & (ab <= 0.1 * r)
            bull, bear = d & down, d & up
        elif which == 'marubozu':     # a candle of body only: expect more of the same
            m = (ab >= 0.9 * r) & (r >= a)
            bull, bear = m & (b > 0), m & (b < 0)
        elif which == 'tweezer':
            bull = ok & down & (b1 < 0) & (b > 0) & (np.abs(l - l1) <= 0.05 * a)
            bear = ok & up & (b1 > 0) & (b < 0) & (np.abs(h - h1) <= 0.05 * a)
    out[bull] = 1
    out[bear] = -1
    return out


def candle_signal(M, pat, tf, hold):
    """In the direction of the pattern from the close of its candle, for the next `hold` candles of
    that timeframe; a newer pattern takes over."""
    key = ('cdl', pat, tf)
    if key not in M.cache:
        o, h, l, c, ends = candles_of(M, CDL_TF[tf])
        M.cache[key] = (patterns(o, h, l, c, CDL_NAMES[pat]), ends)
    d, ends = M.cache[key]
    s = np.zeros(M.n, np.int8)
    for j in np.flatnonzero(d):
        stop = ends[j + hold] if j + hold < len(ends) else M.n
        s[ends[j]:stop] = d[j]
    return s


def signal(M, core, markets):
    fam, p = core[0], core[1:]
    if fam == 'cdl':
        return candle_signal(M, *p)
    c, n = M.c, M.n
    if fam == 'mom':                                    # the price against p hours ago
        x = np.zeros(n, np.int8)
        x[p[0]:] = np.sign(c[p[0]:] - c[:-p[0]])
        return x
    if fam == 'ma':                                     # a fast average against a slow one
        return _sign8(_sma(M, p[0]) - _sma(M, p[1]))
    if fam in ('brk', 'brkx'):                          # a close outside the band of the last p hours
        hi, lo = _band(M, p[0])
        with np.errstate(invalid='ignore'):
            up, dn = c > hi, c < lo
            if fam == 'brk':                            # held until the opposite break
                ev = np.full(n, np.nan)
                ev[up], ev[dn] = 1, -1
                return _ffill(ev)
            mid = (hi + lo) / 2                         # held until the price is back at the middle of the band
            long_ev, short_ev = np.full(n, np.nan), np.full(n, np.nan)
            long_ev[c < mid], long_ev[up] = 0, 1
            short_ev[c > mid], short_ev[dn] = 0, -1
        return _ffill(long_ev) + _ffill(short_ev)
    if fam in ('z', 'zh'):                              # far from the average of p[0] hours: expect it back
        with np.errstate(invalid='ignore', divide='ignore'):
            z = (c - _sma(M, p[0])) / _sd(M, p[0])
            k = p[1] / 10
            if fam == 'z':                              # only while it is that far away
                return (np.where(z < -k, 1, 0) - np.where(z > k, 1, 0)).astype(np.int8)
            long_ev, short_ev = np.full(n, np.nan), np.full(n, np.nan)      # held until the average is reached
            long_ev[z >= 0], long_ev[z < -k] = 0, 1
            short_ev[z <= 0], short_ev[z > k] = 0, -1
        return _ffill(long_ev) + _ffill(short_ev)
    if fam == 'rsi':                                    # RSI low: buy; high: sell
        with np.errstate(invalid='ignore'):
            r = _rsi(M, p[0])
            return (np.where(r < p[1], 1, 0) - np.where(r > 100 - p[1], 1, 0)).astype(np.int8)
    if fam == 'prev':                                   # the direction of the last p days, held the whole next day
        v = np.zeros(M.D, np.int8)
        L = p[0]
        v[L + 1:] = np.sign(M.dclose[L:-1] - M.dclose[:-L - 1])
        return _next(v[M.day_id])
    same_day = np.r_[M.day_id[1:] == M.day_id[:-1], False]      # the next bar belongs to the same day
    if fam == 'gap':                                    # today opened above or below yesterday's close; rest of the day
        v = np.zeros(M.D, np.int8)
        v[1:] = np.sign(M.o[M.starts[1:]] - M.dclose[:-1])
        return np.where(same_day, v[M.day_id], 0).astype(np.int8)
    if fam in ('open', 'home'):                         # the move of the first p hours of the day / the home session; rest of the day
        K = p[0]
        if fam == 'open':
            ref = M.starts.copy()
        else:
            first_home = np.flatnonzero((M.srv == M.home[0]) & True)
            ref = np.full(M.D, -1)
            ref[M.day_id[first_home]] = first_home
        done = ref + K - 1
        ok = (ref >= 0) & (done <= M.last)
        v = np.zeros(M.D, np.int8)
        v[ok] = np.sign(c[done[ok]] - M.o[ref[ok]])
        done = np.where(ok, done, n)
        return np.where(same_day & (np.arange(n) >= done[M.day_id]), v[M.day_id], 0).astype(np.int8)
    if fam == 'lead':                                   # which way another market moved in the last p[1] hours
        leader = markets.get(LEADERS[p[0]])
        if leader is None or leader is M:
            return np.zeros(n, np.int8)
        s = signal(leader, ('mom', p[1]), markets)
        at = np.searchsorted(leader.tsec, M.tsec, side='right') - 1
        fresh = (at >= 0) & (M.tsec - leader.tsec[np.maximum(at, 0)] <= 2 * 3600)
        return np.where(fresh, s[np.maximum(at, 0)], 0).astype(np.int8)
    if fam == 'clock':                                  # every day from hour p[0], for p[1] hours
        hours = [(p[0] + k) % 24 for k in range(p[1])]
        return _next(np.isin(M.srv, hours).astype(np.int8))
    if fam == 'day':                                    # every Monday, Tuesday, ...
        return _next((M.dow_day[M.day_id] == p[0]).astype(np.int8))
    raise ValueError(core)


def singles():
    out = [('mom', L) for L in (4, 8, 16, 24, 48, 72, 120, 240, 480, 960)]
    out += [('ma', f, s) for f, s in ((8, 24), (12, 48), (24, 72), (24, 120), (48, 240), (72, 480), (120, 960), (240, 1920))]
    out += [(fam, N) for fam in ('brk', 'brkx') for N in (8, 16, 24, 48, 96, 240, 480)]
    out += [(fam, N, k) for fam in ('z', 'zh') for N in (12, 24, 48, 120, 240) for k in (15, 20, 25)]
    out += [('rsi', N, lo) for N in (2, 3, 5, 9, 14) for lo in (10, 20, 30)]
    out += [('prev', L) for L in (1, 2, 3, 5)]
    out += [('gap',)]
    out += [(fam, K) for fam in ('open', 'home') for K in (1, 2, 3)]
    out += [('lead', m, L) for m in range(len(LEADERS)) for L in (1, 4, 24)]
    out += [('clock', a, k) for a in range(24) for k in (1, 3, 6, 12)]
    out += [('day', d) for d in range(5)]
    return out


def level_cores(level):
    """The fixed list of a level, in a fixed shuffled order."""
    one = singles()
    if level == 'A':
        cores = [(s,) for s in one]
    else:
        mix = [s for s in one if s[0] not in ('clock', 'day')]
        k = 2 if level == 'B' else 3
        cores = [combo for combo in itertools.combinations(mix, k) if len({s[0] for s in combo}) == k]
    random.Random(SEED + ord(level)).shuffle(cores)
    return cores


def core_signal(M, core, markets):
    """One signal, or several that have to agree."""
    x = signal(M, core[0], markets)
    for other in core[1:]:
        y = signal(M, other, markets)
        x = np.where(x == y, x, 0).astype(np.int8)
    return x


def mod_options(core):
    """The filters a rule of this kind is tried with (no combination that would be the same rule twice)."""
    fam = core[0][0] if len(core) == 1 else ''
    sides = (0,) if fam in ('clock', 'day') else SIDES
    windows = (0,) if fam == 'clock' else WINDOWS
    weekdays = (0,) if fam == 'day' else WEEKDAYS
    return sides, windows, weekdays


# ---------------------------------------------------------------- the engine
def base_held(M, sig, direction, trend, side, trend_sig):
    """The position bar by bar before the session filters: the signal, turned, filtered, moved one bar on."""
    x = sig if direction == 1 else -sig
    if trend == 1:
        x = np.where(x == trend_sig, x, 0)
    elif trend == 2:
        x = np.where(x == -trend_sig, x, 0)
    if side == 1:
        x = np.maximum(x, 0)
    elif side == 2:
        x = np.minimum(x, 0)
    held = np.zeros(M.n, np.int8)
    held[1:] = x[:-1]
    return held


def run_S(M, hraw, mask):
    """Result per day on the search stretch, and the number of round trips."""
    nS = M.nS
    hm = hraw[:nS] if mask is None else hraw[:nS] * mask
    if M.gidxS is not None:
        hm = hm[M.gidxS]
    d = np.diff(hm)
    pnl = hm * M.xwS
    pnl[1:] -= np.maximum(d, 0) * M.buywS[1:] + np.abs(d) * M.sidewS[1:]
    daily = np.add.reduceat(pnl, M.startsS).astype(np.float64)
    prev = hm[M.prevS]
    daily += np.where(prev > 0, M.finlS, np.where(prev < 0, M.finsS, 0))
    return daily, int(np.abs(d).sum(dtype=np.int64)) // 2


def run_full(M, hraw, mods, stress=False):
    """Result per day over the whole history, the round trips on each stretch, and per day the part
    of the result the market's drift explains."""
    parts = [x for x in (M.windows[mods[0]], M.vols[mods[1]], M.weekdays[mods[2]]) if x is not None]
    hm = hraw
    for x in parts:
        hm = hm * x
    if M.gidx is not None:
        hm = hm[M.gidx]
    d = np.diff(hm)
    buyw, sidew = (M.buyw2, M.sidew2) if stress else (M.buyw, M.sidew)
    pnl = hm * M.xw
    pnl[1:] -= np.maximum(d, 0) * buyw[1:] + np.abs(d) * sidew[1:]
    daily = np.add.reduceat(pnl, M.starts).astype(np.float64)
    prev = hm[M.prev]
    daily += np.where(prev > 0, M.finl, np.where(prev < 0, M.fins, 0))
    turns = np.r_[0, np.abs(d)].astype(np.int64)
    per_day = np.add.reduceat(turns, M.starts)
    trades = (int(per_day[:M.dS].sum()) // 2, int(per_day[M.dS:M.dC].sum()) // 2, int(per_day[M.dC:].sum()) // 2)
    drift = np.add.reduceat(hm * M.mw, M.starts).astype(np.float64)
    return daily, trades, drift


def series(markets, G, scope, held, mods, stress=False):
    """A rule's result per day on a market or a group (days without data left out): the money, the
    money minus the drift, the round trips per market on each stretch, and where the check and the
    final stretch begin."""
    if scope in G.members:
        syms = G.members[scope]
        real, drift, trades = np.zeros(len(G.days)), np.zeros(len(G.days)), np.zeros(3)
        for sym in syms:
            M = markets[sym]
            d, tr, dr = run_full(M, held[sym], mods, stress)
            real[M.gmap[M.d0:]] += d[M.d0:]
            drift[M.gmap[M.d0:]] += dr[M.d0:]
            trades += tr
        cnt = G.count[scope]
        live = cnt > 0
        real, drift = real[live] / cnt[live], drift[live] / cnt[live]
        pos = np.flatnonzero(live)
        return real, real - drift, trades / len(syms), (int(np.searchsorted(pos, G.gS)), int(np.searchsorted(pos, G.gC)))
    M = markets[scope]
    d, tr, dr = run_full(M, held[scope], mods, stress)
    return d[M.d0:], (d - dr)[M.d0:], np.array(tr, float), (max(M.dS - M.d0, 0), max(M.dC - M.d0, 0))


def both(real, adj):
    """The weaker of the two readings: t-value and Sharpe of the money and of the money beyond the drift."""
    (t1, s1), (t2, s2) = tstat(real), tstat(adj)
    return min(t1, t2), min(s1, s2)


def tstat(x):
    n = len(x)
    if n < 60:
        return 0.0, 0.0
    sd = x.std(ddof=1)
    if not sd > 0:
        return 0.0, 0.0
    m = x.mean()
    return float(m / sd * math.sqrt(n)), float(m / sd * math.sqrt(252))


def judge_rest(markets, G, scope, held, mods, level):
    """A rule that passed the first sieve: the check stretch, and only if it passes that, the final one."""
    t1, t2, t3 = LEVELS[level]
    real, adj, trades, (a, b) = series(markets, G, scope, held, mods)
    out = {'tC': 0.0, 'shC': 0.0, 'trC': float(trades[1]), 'stage': 1}
    if trades[1] < MIN_TRADES[1]:
        return out
    out['tC'], out['shC'] = both(real[a:b], adj[a:b])
    if out['tC'] < t2:
        return out
    out['stage'] = 2
    out['trF'] = float(trades[2])
    if trades[2] < MIN_TRADES[2]:
        return out
    out['tF'], out['shF'] = both(real[b:], adj[b:])      # the final stretch is looked at here and in the final look of a refinement
    if out['tF'] < t3:
        return out
    # The stress test: spreads and slippage doubled, over the whole history.
    out['stress'] = float(series(markets, G, scope, held, mods, stress=True)[0].mean())
    out['stage'] = 3 if out['stress'] > 0 else 2
    return out


def scan(markets, G, core, level):
    """Every variation of one signal on every market and group: counts, and the rules that pass a sieve."""
    t1 = LEVELS[level][0]
    syms = list(markets)
    sig = {s: core_signal(markets[s], core, markets) for s in syms}
    trend = {s: signal(markets[s], ('mom', 480), markets) for s in syms}
    sides, windows, weekdays = mod_options(core)
    tested = {'fx': 0, 'index': 0, 'metal': 0, 'oil': 0, 'g_fx': 0, 'g_index': 0, 'g_metal_oil': 0, 'g_all': 0}
    passed = {k: 0 for k in tested}
    rows = []
    sums = {g: np.zeros(G.gS) for g in ('fx', 'index', 'metal_oil')}
    for direction, tr, side in itertools.product(DIRS, TRENDS, sides):
        held = {s: base_held(markets[s], sig[s], direction, tr, side, trend[s]) for s in syms}
        if not any(h[:markets[s].nS].any() for s, h in held.items()):
            continue
        for wi, vi, di in itertools.product(windows, VOLS, weekdays):
            mods = (wi, vi, di)
            for a in sums.values():
                a[:] = 0
            trades = {}
            hits = []
            for s in syms:
                M = markets[s]
                daily, n_tr = run_S(M, held[s], M.maskS.get(mods))
                trades[s] = n_tr
                g = 'fx' if M.kind == 'fx' else 'index' if M.kind == 'index' else 'metal_oil'
                sums[g][M.gmap[M.d0:M.dS]] += daily[M.d0:]
                if n_tr >= MIN_TRADES[0]:
                    tested[M.kind] += 1
                    t, sh = tstat(daily[M.d0:])
                    if t >= t1:
                        passed[M.kind] += 1
                        hits.append((s, t, sh, n_tr))
            for g in GROUPS:
                members = G.members[g]
                if not members:
                    continue
                mean_tr = sum(trades[s] for s in members) / len(members)
                if mean_tr < MIN_TRADES[0]:
                    continue
                tested['g_' + g] += 1
                total = sums['fx'] + sums['index'] + sums['metal_oil'] if g == 'all' else sums[g]
                cnt = G.count[g][:G.gS]
                live = cnt > 0
                t, sh = tstat(total[live] / cnt[live])
                if t >= t1:
                    passed['g_' + g] += 1
                    hits.append((g, t, sh, mean_tr))
            for scope, t, sh, n_tr in hits:
                row = {'scope': scope, 'dir': direction, 'trend': tr, 'side': side, 'win': wi, 'vol': vi, 'wd': di,
                       'tS': round(t, 3), 'shS': round(sh, 3), 'trS': round(float(n_tr), 1)}
                row.update(judge_rest(markets, G, scope, held, mods, level))
                rows.append(row)
    return tested, passed, rows


# ---------------------------------------------------------------- names, for the journal
HOURS = lambda k: f'{k} uur', lambda k: f'{k} hours'


def core_text(core, lang):
    nl = lang == 'nl'
    parts = []
    for s in core:
        fam, p = s[0], s[1:]
        if fam == 'mom':
            parts.append(f'trend over {p[0]} uur' if nl else f'trend over {p[0]} hours')
        elif fam == 'ma':
            parts.append(f'gemiddelde van {p[0]} uur tegen dat van {p[1]} uur' if nl else f'{p[0]}-hour average against the {p[1]}-hour one')
        elif fam == 'brk':
            parts.append(f'uitbraak uit {p[0]} uur' if nl else f'breakout of {p[0]} hours')
        elif fam == 'brkx':
            parts.append(f'uitbraak uit {p[0]} uur, tot terug in het midden' if nl else f'breakout of {p[0]} hours, held to the middle')
        elif fam == 'z':
            parts.append(f'ver van het gemiddelde van {p[0]} uur' if nl else f'far from the {p[0]}-hour average')
        elif fam == 'zh':
            parts.append(f'ver van het gemiddelde van {p[0]} uur, tot terug bij het gemiddelde' if nl else f'far from the {p[0]}-hour average, held back to it')
        elif fam == 'rsi':
            parts.append(f'RSI({p[0]}) onder {p[1]} of boven {100 - p[1]}' if nl else f'RSI({p[0]}) below {p[1]} or above {100 - p[1]}')
        elif fam == 'prev':
            parts.append(f'richting van de laatste {p[0]} dagen' if nl else f'direction of the last {p[0]} days')
        elif fam == 'gap':
            parts.append('opening boven of onder het slot van gisteren' if nl else "open above or below yesterday's close")
        elif fam == 'open':
            parts.append(f'eerste {p[0]} uur van de dag' if nl else f'first {p[0]} hours of the day')
        elif fam == 'home':
            parts.append(f'eerste {p[0]} uur van de thuissessie' if nl else f'first {p[0]} hours of the home session')
        elif fam == 'lead':
            parts.append(f'{LEADERS[p[0]]} in de laatste {p[1]} uur' if nl else f'{LEADERS[p[0]]} over the last {p[1]} hours')
        elif fam == 'clock':
            parts.append(f'elke dag van {p[0]:02d}:00 tot {(p[0] + p[1]) % 24:02d}:00' if nl else f'every day from {p[0]:02d}:00 to {(p[0] + p[1]) % 24:02d}:00')
        elif fam == 'cdl':
            names = CDL_NL if nl else CDL_EN
            tf = {'H1': ('uur', 'hourly'), 'H4': ('4-uurs', '4-hour'), 'D1': ('dag', 'daily')}[CDL_TF[p[1]]]
            parts.append(f'{names[CDL_NAMES[p[0]]]} op {tf[0]}kaarsen, {p[2]} kaars(en) vast' if nl else f'{names[CDL_NAMES[p[0]]]} on {tf[1]} candles, held {p[2]}')
        elif fam == 'day':
            names = ['maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag'] if nl else ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']
            parts.append(f'elke {names[p[0]]}' if nl else f'every {names[p[0]]}')
    return ' + '.join(parts)


def rule_text(core, row, lang):
    nl = lang == 'nl'
    bits = [core_text(core, lang)]
    if row['dir'] == -1:
        bits.append('omgekeerd' if nl else 'reversed')
    if row['trend']:
        bits.append(('alleen met de lange trend mee' if nl else 'only with the long trend') if row['trend'] == 1 else ('alleen tegen de lange trend in' if nl else 'only against the long trend'))
    if row['side']:
        bits.append(('alleen kopen' if nl else 'buys only') if row['side'] == 1 else ('alleen verkopen' if nl else 'sells only'))
    win = [None, ('Aziatische uren', 'Asian hours'), ('Europese uren', 'European hours'), ('Amerikaanse uren', 'US hours'),
           ('de thuissessie', 'the home session'), ('buiten de thuissessie', 'outside the home session')][row['win']]
    if win:
        bits.append(win[0] if nl else win[1])
    if row['vol']:
        bits.append(('na onrustige dagen' if nl else 'after restless days') if row['vol'] == 1 else ('na rustige dagen' if nl else 'after calm days'))
    if row['wd']:
        names = ['maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag'] if nl else ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']
        bits.append(('alleen op ' if nl else 'only on ') + names[row['wd'] - 1])
    scope = {'fx': ('alle valutaparen', 'all currency pairs'), 'index': ('alle beursindexen', 'all stock indices'),
             'metal_oil': ('goud, zilver en olie', 'gold, silver and oil'), 'all': ('alle markten', 'all markets')}.get(row['scope'])
    where = (scope[0] if nl else scope[1]) if scope else row['scope']
    return ', '.join(bits) + (' — op ' if nl else ' — on ') + where


def family_key(core):
    return '+'.join(sorted(s[0] for s in core))


# ---------------------------------------------------------------- refining what shows promise
# A rule with promise: it passed the first sieve and did at least POTENTIAL on the check stretch.
# Refining moves it one step at a time (one setting a little up or down, or one filter changed) for
# as long as that improves its result on the search and check stretches together. The rule it ends
# on must sit on a plateau (its neighbours do at least PLATEAU of its result: a lone peak is luck),
# and only then is it looked at, once, on the final stretch.
POTENTIAL = 1.5
REFINE_STEPS = 8
REFINE_MIN_T = 2.5            # what refining has to reach before the final stretch is looked at
REFINE_BAR = (3.0, 0.5)       # the final stretch: t-value and Sharpe ratio (the weaker of money / beyond drift)
PLATEAU = 0.5


def as_core(core):
    return tuple(tuple(s) for s in core)


def cand_key(c):
    """Rules close enough to count as one: refined once."""
    return f"{family_key(as_core(c['core']))}|{c['scope']}|{c['dir']}|{c['side']}"


def neighbours_core(core):
    """The signal with one of its settings a step up or down."""
    out = []
    for i, s in enumerate(core):
        fam, p = s[0], list(s[1:])
        for j, v in enumerate(p):
            if (fam in ('lead', 'day') and j == 0) or (fam == 'cdl' and j < 2):
                continue
            if fam == 'clock' and j == 0:
                vals = [(v - 1) % 24, (v + 1) % 24]
            elif fam in ('z', 'zh', 'rsi') and j == 1:
                vals = [v - 5, v + 5]
            elif v <= 6:
                vals = [v - 1, v + 1]
            else:
                vals = [int(round(v / 1.5)), int(round(v * 1.5))]
            for nv in vals:
                if nv < (0 if fam == 'clock' and j == 0 else 1) or nv == v:
                    continue
                if (fam in ('z', 'zh') and j == 1 and not 5 <= nv <= 40) or (fam == 'rsi' and j == 1 and not 5 <= nv <= 45):
                    continue
                if (fam == 'clock' and j == 1 and nv > 23) or (fam in ('open', 'home') and nv > 8) or (fam == 'prev' and nv > 20) or (fam == 'cdl' and nv > 48):
                    continue
                q = p.copy()
                q[j] = nv
                if fam == 'ma' and q[0] >= q[1]:
                    continue
                c2 = list(core)
                c2[i] = (fam, *q)
                out.append(tuple(c2))
    return out


def neighbours_mods(rule):
    sides, windows, weekdays = mod_options(rule['core'])
    out = []
    for k, vals in (('trend', TRENDS), ('side', sides), ('win', windows), ('vol', VOLS), ('wd', weekdays)):
        out += [dict(rule, **{k: v}) for v in vals if v != rule[k]]
    return out


def held_for(markets, G, scope, rule, cache):
    syms = G.members[scope] if scope in G.members else [scope]
    held = {}
    for s in syms:
        M = markets[s]
        if (s, rule['core']) not in cache:
            cache[(s, rule['core'])] = core_signal(M, rule['core'], markets)
        if (s, 'trend') not in cache:
            cache[(s, 'trend')] = signal(M, ('mom', 480), markets)
        held[s] = base_held(M, cache[(s, rule['core'])], rule['dir'], rule['trend'], rule['side'], cache[(s, 'trend')])
    return held, (rule['win'], rule['vol'], rule['wd'])


def refine_one(markets, G, cand):
    """Refines one promising rule; returns what happened (the final stretch is looked at once at most)."""
    scope = cand['scope']
    rule = {'core': as_core(cand['core']), 'scope': scope, 'dir': cand['dir'], 'trend': cand['trend'], 'side': cand['side'],
            'win': cand['win'], 'vol': cand['vol'], 'wd': cand['wd']}
    sigs, scores = {}, {}

    def score(r):
        k = json.dumps(r, sort_keys=True)
        if k not in scores:
            held, mods = held_for(markets, G, scope, r, sigs)
            real, adj, trades, (a, b) = series(markets, G, scope, held, mods)
            enough = trades[0] + trades[1] >= MIN_TRADES[0] + MIN_TRADES[1]
            scores[k] = both(real[:b], adj[:b])[0] if enough else -9.0
        return scores[k]

    start = cur_t = score(rule)
    cur, steps = rule, 0
    for _ in range(REFINE_STEPS):
        best, best_t = None, cur_t
        for r in [dict(cur, core=c) for c in neighbours_core(cur['core'])] + neighbours_mods(cur):
            t = score(r)
            if t > best_t + 0.1:
                best, best_t = r, t
        if best is None:
            break
        cur, cur_t, steps = best, best_t, steps + 1
    near = [score(dict(cur, core=c)) for c in neighbours_core(cur['core'])] or [score(r) for r in neighbours_mods(cur)]
    plateau = float(np.median(near)) if near else 0.0
    out = {'key': cand_key(cand), 'found': cand.get('found'), 'level': cand.get('level'), 'scope': scope,
           'from': {'nl': rule_text(rule['core'], rule, 'nl'), 'en': rule_text(rule['core'], rule, 'en')},
           'to': {'nl': rule_text(cur['core'], cur, 'nl'), 'en': rule_text(cur['core'], cur, 'en')},
           'core': cur['core'], 'rule': {k: v for k, v in cur.items() if k != 'core'},
           'tStart': round(start, 2), 'tTrain': round(cur_t, 2), 'plateau': round(plateau, 2), 'steps': steps, 'tried': len(scores),
           'tC0': cand.get('tC')}
    if cur_t < REFINE_MIN_T:
        out['verdict'] = 'weak'
        return out
    if plateau < PLATEAU * cur_t:
        out['verdict'] = 'peak'
        return out
    held, mods = held_for(markets, G, scope, cur, sigs)
    real, adj, trades, (a, b) = series(markets, G, scope, held, mods)
    tF, shF = both(real[b:], adj[b:]) if trades[2] >= MIN_TRADES[2] else (0.0, 0.0)
    out.update(looked=True, tF=round(tF, 2), shF=round(shF, 2), trF=round(float(trades[2]), 1))
    if tF < REFINE_BAR[0] or shF < REFINE_BAR[1]:
        out['verdict'] = 'held' if tF >= POTENTIAL else 'faded'
        return out
    out['stress'] = float(series(markets, G, scope, held, mods, stress=True)[0].mean())
    out['verdict'] = 'candidate' if out['stress'] > 0 else 'held'
    return out


def refine_main(a, markets, G, began):
    """Works through the promising rules the search wrote down, best first, until the time is up."""
    state = load_json(a.state, {'version': 1, 'started': int(time.time() * 1000), 'done': {}, 'results': [], 'counts': {}, 'seconds': 0.0})
    cand_file = a.candidates
    while time.time() - began < a.minutes * 60:
        waiting = {}
        if os.path.exists(cand_file):
            with open(cand_file, encoding='utf-8') as f:
                for line in f:
                    try:
                        c = json.loads(line)
                    except ValueError:
                        continue
                    k = cand_key(c)
                    if k not in state['done'] and (k not in waiting or c['tC'] > waiting[k]['tC']):
                        waiting[k] = c
        state['waiting'] = len(waiting)
        if not waiting:
            state['now'] = None
            save_state(a.state, state)
            print('nothing waiting to be refined', flush=True)
            break
        cand = max(waiting.values(), key=lambda c: (min(c['tS'], c['tC'] + 1.5), c['tC']))
        rule = {'core': as_core(cand['core']), **{k: cand[k] for k in ('scope', 'dir', 'trend', 'side', 'win', 'vol', 'wd')}}
        state['now'] = {'nl': rule_text(rule['core'], rule, 'nl'), 'en': rule_text(rule['core'], rule, 'en')}
        save_state(a.state, state)
        t0 = time.time()
        res = refine_one(markets, G, cand)
        res['took'] = round(time.time() - t0, 1)
        res['date'] = time.strftime('%Y-%m-%d', time.gmtime())
        state['done'][res['key']] = res['verdict']
        state['counts'][res['verdict']] = state['counts'].get(res['verdict'], 0) + 1
        state['looked'] = state.get('looked', 0) + (1 if res.get('looked') else 0)
        if res['verdict'] == 'candidate':
            state.setdefault('candidates', []).append(res)
        state['results'] = (state['results'] + [res])[-30:]
        state['seconds'] = round(state['seconds'] + res['took'], 1)
        state['updated'] = int(time.time() * 1000)
        state['waiting'] = len(waiting) - 1
        save_state(a.state, state)
        print(f"refined {res['from']['en']} -> {res['to']['en']}: train t {res['tStart']} -> {res['tTrain']} in {res['steps']} steps "
              f"({res['tried']} tried), plateau {res['plateau']}, final {res.get('tF', '-')} · {res['verdict']} · {res['took']} s", flush=True)
    state['now'] = None
    save_state(a.state, state)
    return 0


# ---------------------------------------------------------------- state
def load_json(path, default):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def load_state(path):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {'version': 1, 'started': int(time.time() * 1000), 'level': 'A', 'pos': 0, 'levels': {}, 'families': {},
                'kinds': {}, 'finalists': [], 'second': [], 'seconds': 0.0, 'done': False}


def save_state(path, state):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(state, f, ensure_ascii=False)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def add(table, key, tested, s1, s2, s3, sum_tc):
    row = table.setdefault(key, {'tested': 0, 's1': 0, 's2': 0, 's3': 0, 'sumtC': 0.0})
    row['tested'] += tested
    row['s1'] += s1
    row['s2'] += s2
    row['s3'] += s3
    row['sumtC'] = round(row['sumtC'] + sum_tc, 3)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('paths', nargs='*')
    ap.add_argument('--state', default='search-state.json')
    ap.add_argument('--minutes', type=float, default=15)
    ap.add_argument('--placebo', type=int)
    ap.add_argument('--free', action='store_true')
    ap.add_argument('--only', type=int)
    ap.add_argument('--refine', action='store_true', help='refine the promising rules the search wrote down')
    ap.add_argument('--candidates', default='search-state-candidates.jsonl')
    ap.add_argument('--selftest', action='store_true')
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    fx_folder, fx_spreads, mk_folder, mk_spreads, rates_folder = a.paths
    began = time.time()
    state = {} if a.refine else load_state(a.state)
    if state.get('done'):
        print('The list is finished: nothing left to try.')
        return 0
    frames = load_frames(fx_folder, mk_folder)
    profs = {**json.load(open(fx_spreads)), **json.load(open(mk_spreads))}
    frames = {s: v for s, v in frames.items() if s in profs}
    until = pd.Timestamp(max(int(df['time'].iloc[-1]) for _, df in frames.values()), unit='s', tz='UTC')
    from carry_daily import load_rates
    rates, _ = load_rates(rates_folder, until)
    if a.placebo is not None:
        rng = np.random.default_rng(a.placebo)
        frames = {s: (k, placebo(df, rng)) for s, (k, df) in frames.items()}
    markets = {s: prepare(s, k, df, profs[s], rates, free=a.free) for s, (k, df) in frames.items()}
    G = finish(markets)
    print(f'{len(markets)} markets ({", ".join(f"{g} {len(m)}" for g, m in G.members.items())}) · search to {S_END:%Y-%m}, check to {C_END:%Y-%m}, '
          f'final to {pd.Timestamp(G.days[-1]):%Y-%m-%d} · ready in {time.time() - began:.0f} s' + (' · PLACEBO' if a.placebo is not None else ''), flush=True)
    if a.refine:
        return refine_main(a, markets, G, began)
    passers = os.path.splitext(a.state)[0] + '-passers.csv'
    promising = os.path.splitext(a.state)[0] + '-candidates.jsonl'
    done_now = 0
    while time.time() - began < a.minutes * 60:
        level = state['level']
        cores = level_cores(level)
        state.setdefault('sizes', {})[level] = len(cores)
        if state['pos'] >= len(cores) or (a.only is not None and state['pos'] >= a.only):
            nxt = {'A': 'B', 'B': 'C'}.get(level)
            if nxt is None or a.only is not None:
                state['done'] = True
                save_state(a.state, state)
                print(f'Level {level} is finished.', flush=True)
                break
            state['level'], state['pos'] = nxt, 0
            save_state(a.state, state)
            continue
        core = cores[state['pos']]
        t0 = time.time()
        state['now'] = {'nl': core_text(core, 'nl'), 'en': core_text(core, 'en')}
        save_state(a.state, state)
        tested, passed, rows = scan(markets, G, core, level)
        n_tested, n1 = sum(tested.values()), len(rows)
        n2 = sum(1 for r in rows if r['stage'] >= 2)
        n3 = sum(1 for r in rows if r['stage'] >= 3)
        sum_tc = sum(r['tC'] for r in rows if r['trC'] >= MIN_TRADES[1])
        add(state['levels'], level, n_tested, n1, n2, n3, sum_tc)
        add(state['families'], level + ':' + family_key(core), n_tested, n1, n2, n3, sum_tc)
        for kind in tested:
            mine = [r for r in rows if (('g_' + r['scope']) if r['scope'] in G.members else markets[r['scope']].kind) == kind]
            add(state['kinds'], level + ':' + kind, tested[kind], len(mine), sum(1 for r in mine if r['stage'] >= 2),
                sum(1 for r in mine if r['stage'] >= 3), sum(r['tC'] for r in mine if r['trC'] >= MIN_TRADES[1]))
        stamp = time.strftime('%Y-%m-%d %H:%M', time.gmtime())
        fresh = not os.path.exists(passers)
        with open(passers, 'a', newline='') as f:
            wr = csv.writer(f)
            if fresh:
                wr.writerow(['found', 'level', 'core', 'scope', 'dir', 'trend', 'side', 'win', 'vol', 'wd', 'tS', 'shS', 'trS', 'tC', 'shC', 'trC', 'tF', 'shF', 'trF', 'stress', 'stage'])
            for r in rows:
                wr.writerow([stamp, level, json.dumps(core, separators=(',', ':')), r['scope'], r['dir'], r['trend'], r['side'], r['win'], r['vol'], r['wd'],
                             r['tS'], r['shS'], r['trS'], round(r['tC'], 3), round(r['shC'], 3), r['trC'],
                             round(r['tF'], 3) if 'tF' in r else '', round(r['shF'], 3) if 'shF' in r else '', r.get('trF', ''),
                             f"{r['stress']:.3g}" if 'stress' in r else '', r['stage']])
        with open(promising, 'a', encoding='utf-8') as f:
            for r in rows:
                if r['trC'] >= MIN_TRADES[1] and r['tC'] >= POTENTIAL:
                    f.write(json.dumps({'found': stamp, 'level': level, 'core': core, 'scope': r['scope'], 'dir': r['dir'], 'trend': r['trend'],
                                        'side': r['side'], 'win': r['win'], 'vol': r['vol'], 'wd': r['wd'], 'tS': r['tS'], 'tC': round(r['tC'], 3)},
                                       separators=(',', ':')) + '\n')
        state['promising'] = state.get('promising', 0) + sum(1 for r in rows if r['trC'] >= MIN_TRADES[1] and r['tC'] >= POTENTIAL)
        for r in rows:
            if r['stage'] >= 2:
                item = {'found': stamp, 'level': level, 'core': core, 'rule': {'nl': rule_text(core, r, 'nl'), 'en': rule_text(core, r, 'en')},
                        'scope': r['scope'], 'tS': r['tS'], 'tC': round(r['tC'], 2), 'tF': round(r['tF'], 2) if 'tF' in r else None,
                        'shS': r['shS'], 'shC': round(r['shC'], 2), 'shF': round(r['shF'], 2) if 'shF' in r else None,
                        'stress': r.get('stress'), 'passed': r['stage'] >= 3}
                if r['stage'] >= 3:
                    state['finalists'].append(item)
                state['second'] = (state['second'] + [item])[-12:]
        took = time.time() - t0
        state['pos'] += 1
        state['seconds'] = round(state['seconds'] + took, 1)
        state['rate'] = round(n_tested / took * 60) if took > 0 else 0
        state['updated'] = int(time.time() * 1000)
        save_state(a.state, state)
        done_now += 1
        exp1 = n_tested * chance(LEVELS[level][0])
        print(f'{level} {state["pos"]}/{len(cores)} {core_text(core, "en")} · {n_tested} rules · sieve 1: {n1} (luck {exp1:.1f}) · sieve 2: {n2} · final: {n3} · {took:.0f} s', flush=True)
    print(f'slice done: {done_now} signals in {time.time() - began:.0f} s', flush=True)
    return 0


# ---------------------------------------------------------------- checks on the machinery itself
def selftest():
    """Made-up markets: the fast engine against a plain loop, and every signal against the same
    signal worked out on a history cut short (a signal that changes when the future is cut off
    was looking at it)."""
    rng = np.random.default_rng(7)

    def fake(sym, kind, hours):
        t0 = 1262304000 + 22 * 3600                      # a Friday evening, to start in a weekend
        t = t0 + 3600 * np.arange(hours)
        ts = pd.to_datetime(t, unit='s', utc=True)
        keep = ~((ts.dayofweek == 5) | ((ts.dayofweek == 6) & (ts.hour < 21)))
        if kind != 'fx':
            keep &= (ts.hour >= 1) & (ts.hour <= 21) & (ts.dayofweek < 5)
        t = t[keep]
        n = len(t)
        r = rng.normal(0, 0.001, n)
        c = 100 * np.exp(np.cumsum(r))
        o = np.r_[100.0, c[:-1] * np.exp(rng.normal(0, 0.0002, n - 1))]
        h = np.maximum(o, c) * np.exp(np.abs(rng.normal(0, 0.0005, n)))
        l = np.minimum(o, c) * np.exp(-np.abs(rng.normal(0, 0.0005, n)))
        return pd.DataFrame({'time': t, 'open': o, 'high': h, 'low': l, 'close': c})

    fx_prof = {'by_server_hour': [5.0] + [0.6] * 23, 'tick_weighted': 0.7, 'commission_pips': 0.7}
    mk_prof = {'pip': 0.1, 'open_by_server_hour': [None, None] + [1.5] * 20 + [None, None], 'commission_pips': 0.2, 'slip_pips': 0.3,
               'swap_long_rate': -0.0002, 'swap_short_rate': 0.00005, 'swap_3day': 4, 'dividend_yield': 0.02}
    rates = pd.DataFrame({'EUR': 1.0, 'USD': 3.0}, index=pd.date_range('2009-01-01', periods=40, freq='MS', tz='UTC'))
    global S_END, C_END, MIN_TRADES
    MIN_TRADES = (10, 5, 5)
    S_END, C_END = pd.Timestamp('2010-10-01'), pd.Timestamp('2011-03-01')
    frames = {'EURUSD': ('fx', fake('EURUSD', 'fx', 14000)), 'US500': ('index', fake('US500', 'index', 14000)), 'XAUUSD': ('metal', fake('XAUUSD', 'metal', 14000))}
    profs = {'EURUSD': fx_prof, 'US500': mk_prof, 'XAUUSD': mk_prof}
    markets = {s: prepare(s, k, df, profs[s], rates) for s, (k, df) in frames.items()}
    G = finish(markets)

    # 1. the engine against a loop that walks the bars one by one
    worst = 0.0
    for sym, M in markets.items():
        for trial in range(6):
            hraw = np.zeros(M.n, np.int8)
            hraw[1:] = np.repeat(rng.integers(-1, 2, M.n // 5 + 1), 5)[:M.n - 1]
            mods = (int(rng.integers(0, 6)), int(rng.integers(0, 3)), int(rng.integers(0, 6)))
            fast, trades, _ = run_full(M, hraw, mods)
            slow = np.zeros(M.D)
            held, changes = 0, 0
            for j in range(M.n):
                want = int(hraw[j])
                for x in (M.windows[mods[0]], M.vols[mods[1]], M.weekdays[mods[2]]):
                    if x is not None and not x[j]:
                        want = 0
                before = held
                if M.can[j]:
                    held = want
                d = held - before
                dy = M.day_id[j]
                if j == M.starts[dy] and j > 0:
                    slow[dy] += M.finl[dy] if before > 0 else M.fins[dy] if before < 0 else 0.0
                slow[dy] += held * M.xw[j] - max(d, 0) * M.buyw[j] - abs(d) * M.sidew[j]
                changes += abs(d)
            worst = max(worst, float(np.abs(fast - slow).max()))
            assert sum(trades) == changes // 2 or abs(sum(trades) - changes // 2) <= 1, (sum(trades), changes)
            fastS, _ = run_S(M, hraw, M.maskS.get(mods))
            worst = max(worst, float(np.abs(fastS[:max(M.dS - 1, 0)] - fast[:max(M.dS - 1, 0)]).max()) if M.dS > 1 else 0.0)
    assert worst < 2e-5, worst
    print(f'engine against the bar-by-bar loop: largest difference {worst:.1e} (a day is about 1e-2)')

    # 2. no signal may change when the future is cut off
    cuts = (3000, 5200, 8111)
    checked = 0
    cdl_cores = [(('cdl', pt, tf, k),) for pt in range(len(CDL_NAMES)) for tf in range(3) for k in (1, 6)]
    for core in [(s,) for s in singles()] + cdl_cores + level_cores('B')[:40] + level_cores('C')[:20]:
        for sym, M in markets.items():
            full = core_signal(M, core, markets)
            for cut in cuts:
                if cut >= M.n:
                    continue
                short = {}
                t_cut = M.tsec[cut]
                for s2, (k2, df2) in frames.items():
                    short[s2] = prepare(s2, k2, df2[df2['time'] < t_cut].reset_index(drop=True), profs[s2], rates)
                part = core_signal(short[sym], core, short)
                m = short[sym].n - 1                     # the last bar of a cut history cannot know its own next bar
                assert np.array_equal(part[:m], full[:m]), (core, sym, cut, int(np.flatnonzero(part[:m] != full[:m])[0]))
                checked += 1
    print(f'{checked} signals worked out again on a history cut short: none of them changed')

    # 2b. hand-made candles are recognised as the pattern they were drawn to be
    def made(rows):
        o, h, l, c = (np.array(x, float) for x in zip(*rows))
        return o, h, l, c
    fall = [(110 - 1.2 * k, 110.4 - 1.2 * k, 108.6 - 1.2 * k, 109 - 1.2 * k) for k in range(20)]   # twenty falling candles
    hammer = made(fall + [(85.0, 85.2, 82.0, 85.1)])
    assert patterns(*hammer, 'pin')[-1] == 1 and patterns(*hammer, 'hang')[-1] == 0
    engulf = made(fall + [(85.0, 85.3, 83.6, 83.8), (83.6, 85.6, 83.4, 85.5)])
    assert patterns(*engulf, 'engulf')[-1] == 1
    doji = made(fall + [(85.0, 86.0, 84.0, 85.02)])
    assert patterns(*doji, 'doji')[-1] == 1
    rise = [(90 + 1.2 * k, 91.4 + 1.2 * k, 89.6 + 1.2 * k, 91 + 1.2 * k) for k in range(20)]
    star = made(rise + [(114.5, 117.0, 114.4, 115.0)])
    assert patterns(*star, 'pin')[-1] == -1
    h4 = candles_of(markets['EURUSD'], 'H4')
    assert np.all(np.diff(h4[4]) > 0) and h4[4][-1] == markets['EURUSD'].n - 1
    print('candlestick shapes: hammer, engulfing, doji and shooting star recognised; 4-hour candles built')

    # 3. sizes and filters are known before the bar opens
    for sym, (k, df) in frames.items():
        M = markets[sym]
        cut = 6000
        short = prepare(sym, k, df.iloc[:cut].reset_index(drop=True), profs[sym], rates)
        m = int(short.starts[-1])                         # whole days only: the last day of a cut history is not finished
        assert np.allclose(short.wday[:short.D - 1], M.wday[:short.D - 1])
        for a_, b_ in zip(short.vols[1:] + short.weekdays[1:] + short.windows[1:], M.vols[1:] + M.weekdays[1:] + M.windows[1:]):
            assert np.array_equal(a_[:m], b_[:m])
    print('sizes and filters: the same on a history cut short')

    # 4. the placebo keeps the swings and loses the direction
    df = frames['EURUSD'][1]
    pl = placebo(df, np.random.default_rng(3))
    r0, r1 = np.log(df['close'] / df['open']), np.log(pl['close'] / pl['open'])
    assert np.allclose(np.abs(r0), np.abs(r1)) and (pl['high'] >= pl[['open', 'close']].max(axis=1) - 1e-9).all() and (pl['low'] <= pl[['open', 'close']].min(axis=1) + 1e-9).all()
    assert abs(np.corrcoef(r0, r1)[0, 1]) < 0.05
    print('placebo: same size of every bar, direction unrelated to the real one')

    # 5. a scan runs and counts
    tested, passed, rows = scan(markets, G, (('mom', 24),), 'A')
    assert sum(tested.values()) > 1000, tested
    print(f'one signal scanned: {sum(tested.values())} rules judged, {len(rows)} past the first sieve on made-up prices')

    # 6. refining runs, never gets worse on its own stretches, and keeps the final stretch for one look
    for core, scope in (((('ma', 24, 120),), 'EURUSD'), ((('zh', 48, 20), ('lead', 0, 4)), 'all'), ((('clock', 10, 3),), 'index')):
        cand = {'core': core, 'scope': scope, 'dir': 1, 'trend': 0, 'side': 0, 'win': 0, 'vol': 0, 'wd': 0, 'tS': 3.1, 'tC': 1.6}
        res = refine_one(markets, G, cand)
        assert res['tTrain'] >= res['tStart'] - 1e-9, res
        assert len(neighbours_core(as_core(core))) > 0
        print(f"refined on made-up prices: {res['from']['en']} -> {res['to']['en']} · t {res['tStart']} -> {res['tTrain']} · {res['verdict']}")
    print('SELFTEST OK')
    return 0


if __name__ == '__main__':
    sys.exit(main())
