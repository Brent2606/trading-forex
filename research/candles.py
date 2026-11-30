#!/usr/bin/env python3
"""
Candlestick patterns: the textbook rules, the same rules through the sieves of the standing search,
and a model that learns candle shapes by itself. Plan and bar: README, "Candlestick patterns"
(written down before this ran).

    python candles.py <fx hourly> <fx spreads.json> <markets hourly> <markets spreads.json> <rates folder>

Uses the engine of search.py: the same markets, costs, financing, stretches and sieves. Promising
rules go to the refining lane like those of the main search. The last line printed is RESULT {...}.
"""
import json
import math
import sys
import time

import lightgbm as lgb
import numpy as np
import pandas as pd

import search as S

import os

ONLY_MODEL = os.environ.get('ONLY_MODEL') == '1'   # part 3 alone (to print its figures again)
QUICK = os.environ.get('QUICK') == '1'        # a few cells only, on placebo prices: to try the code, not the market
HOLDS = (1,) if QUICK else (1, 3, 6, 12)
BOOK_HOLD = 3                       # the textbook rule: in at the next open, out after three candles
SEEDS = (7,) if QUICK else (7, 11, 23)
MODEL_TF = (0, 1)                   # hourly and 4-hour candles
MODEL_HOLD = 3
GROUPS3 = ('fx', 'index', 'metal_oil')
BAR = (2.5, 2.5, 0.5)               # check t, final t, final Sharpe (the weaker of money / beyond drift); then stress > 0
CANDIDATES = os.devnull if QUICK else 'search-state-candidates.jsonl'
PATTERNS = range(2) if QUICK else range(len(S.CDL_NAMES))


def gross(markets, G, scope, held):
    """The group's result per day before any cost or financing: does the rule know the direction at all?"""
    total = np.zeros(len(G.days))
    for s in G.members[scope]:
        M = markets[s]
        hm = held[s] if M.gidx is None else held[s][M.gidx]
        d = np.add.reduceat(hm * M.xw, M.starts)
        total[M.gmap[M.d0:]] += d[M.d0:]
    cnt = G.count[scope]
    live = cnt > 0
    return total[live] / cnt[live]


def yearly(x):
    return float(np.mean(x) * 252 * 100) if len(x) else 0.0


def sharpe(x):
    sd = np.std(x, ddof=1) if len(x) > 1 else 0
    return float(np.mean(x) / sd * math.sqrt(252)) if sd > 0 else 0.0


def judge(markets, G, scope, held):
    """Check and final stretch after all costs, and the stress test: the bar of the plan."""
    real, adj, trades, (a, b) = S.series(markets, G, scope, held, (0, 0, 0))
    tC, _ = S.both(real[a:b], adj[a:b])
    tF, shF = S.both(real[b:], adj[b:])
    out = {'tC': round(tC, 2), 'tF': round(tF, 2), 'shF': round(shF, 2), 'net': round(yearly(real), 2), 'sharpe': round(sharpe(real), 2),
           'netNew': round(yearly(real[a:]), 2), 'sharpeNew': round(sharpe(real[a:]), 2), 'cut': a}
    out['pass'] = bool(tC >= BAR[0] and tF >= BAR[1] and shF >= BAR[2])
    if out['pass']:
        out['stress'] = float(S.series(markets, G, scope, held, (0, 0, 0), stress=True)[0].mean())
        out['pass'] = out['stress'] > 0
    return out


def hold_signal(M, d, ends, hold):
    s = np.zeros(M.n, np.int8)
    for j in np.flatnonzero(d):
        stop = ends[j + hold] if j + hold < len(ends) else M.n
        s[ends[j]:stop] = d[j]
    return s


def features(M, tf):
    """Per candle, known at its close: the shape of the last three candles in ATRs, the gap, and where
    the price stands against its 10- and 50-candle averages."""
    o, h, l, c, ends = S.candles_of(M, S.CDL_TF[tf])
    a = S.candle_atr(h, l, c)
    cols = []
    for k in range(3):
        sh = (lambda x, k=k: np.r_[np.full(k, np.nan), x[:-k]] if k else x)
        oo, hh, ll, cc, aa = sh(o), sh(h), sh(l), sh(c), sh(a)
        r = hh - ll
        cols += [(cc - oo) / aa, (hh - np.maximum(oo, cc)) / aa, (np.minimum(oo, cc) - ll) / aa, r / aa, np.where(r > 0, (cc - ll) / np.where(r > 0, r, 1), 0.5)]
    pc = np.r_[np.nan, c[:-1]]
    cols.append((o - pc) / a)
    for n in (10, 50):
        cols.append((c - pd.Series(c).rolling(n).mean().to_numpy()) / a)
    X = np.column_stack(cols).astype(np.float32)
    nxt = np.r_[o[1:], np.nan]
    out = np.r_[o[1 + MODEL_HOLD:], np.full(1 + MODEL_HOLD, np.nan)]
    y = np.where(np.isfinite(out) & np.isfinite(nxt), (out > nxt).astype(float), np.nan)
    end_of_target = np.r_[ends[1 + MODEL_HOLD:], np.full(1 + MODEL_HOLD, M.n)]
    return X, y, ends, end_of_target


def learned(markets, G, log):
    """The model that learns candle shapes: one per group and timeframe, trained on the search stretch only."""
    cells = []
    for tf in MODEL_TF:
        feats = {s: features(markets[s], tf) for s in markets}
        for g in GROUPS3:
            syms = G.members[g]
            Xs, ys = [], []
            for s in syms:
                M = markets[s]
                X, y, ends, eot = feats[s]
                w_ok = M.wday[M.day_id[ends]] > 0
                train = (eot < M.nS) & np.isfinite(y) & np.isfinite(X).all(axis=1) & w_ok
                Xs.append(X[train])
                ys.append(y[train])
            X_tr, y_tr = np.vstack(Xs), np.concatenate(ys)
            for seed in SEEDS:
                model = lgb.LGBMClassifier(n_estimators=300, learning_rate=0.03, num_leaves=31, min_child_samples=300, subsample=0.8, subsample_freq=1,
                                           colsample_bytree=0.8, random_state=seed, verbose=-1)
                model.fit(X_tr, y_tr)
                p_tr = model.predict_proba(X_tr)[:, 1]
                hi, lo = np.quantile(p_tr, 0.9), np.quantile(p_tr, 0.1)
                held, trend = {}, {}
                for s in markets:
                    M = markets[s]
                    if s not in syms:
                        held[s] = np.zeros(M.n, np.int8)
                        continue
                    X, _, ends, _ = feats[s]
                    p = np.full(len(X), 0.5)
                    okr = np.isfinite(X).all(axis=1)
                    p[okr] = model.predict_proba(X[okr])[:, 1]
                    d = np.where(p >= hi, 1, np.where(p <= lo, -1, 0)).astype(np.int8)
                    held[s] = S.base_held(M, hold_signal(M, d, ends, MODEL_HOLD), 1, 0, 0, None)
                res = judge(markets, G, g, held)
                gr = gross(markets, G, g, held)
                new = gr[res['cut']:]              # from 2020: years the model never saw
                res.update(tf=S.CDL_TF[tf], group=g, seed=seed, rows=int(len(y_tr)), gross=round(yearly(gr), 2), grossSharpe=round(sharpe(gr), 2),
                           grossNew=round(yearly(new), 2), grossNewSharpe=round(sharpe(new), 2), grossNewT=round(S.tstat(new)[0], 2),
                           grossLearned=round(yearly(gr[:res['cut']]), 2))
                cells.append(res)
                log(f"model {S.CDL_TF[tf]} {g} seed {seed}: before costs, years it learned on {res['grossLearned']:+.1f}%/yr · unseen years (2020 on) "
                    f"{res['grossNew']:+.1f}%/yr before costs (t {res['grossNewT']:+.2f}), {res['netNew']:+.1f}%/yr after · "
                    f"check t {res['tC']:+.2f} · final t {res['tF']:+.2f} · {'PASS' if res['pass'] else 'no'}")
    return cells


def main(fx_folder, fx_spreads, mk_folder, mk_spreads, rates_folder):
    t0 = time.time()

    def log(msg):
        print(f'[{(time.time() - t0) / 60:5.1f} min] {msg}', flush=True)

    frames = S.load_frames(fx_folder, mk_folder)
    profs = {**json.load(open(fx_spreads)), **json.load(open(mk_spreads))}
    frames = {s: v for s, v in frames.items() if s in profs}
    if QUICK:
        rng = np.random.default_rng(5)
        frames = {s: (k, S.placebo(df, rng)) for s, (k, df) in frames.items()}
    until = pd.Timestamp(max(int(df['time'].iloc[-1]) for _, df in frames.values()), unit='s', tz='UTC')
    from carry_daily import load_rates
    rates, _ = load_rates(rates_folder, until)
    markets = {s: S.prepare(s, k, df, profs[s], rates) for s, (k, df) in frames.items()}
    G = S.finish(markets)
    log(f'{len(markets)} markets ready')
    if ONLY_MODEL:
        print('MODEL ' + json.dumps(learned(markets, G, log)))
        return

    # ---- 1. the textbook rules: every pattern and timeframe, held three candles, no filters
    book = []
    for pat in PATTERNS:
        name = S.CDL_NAMES[pat]
        for tf in range(3):
            core = (('cdl', pat, tf, BOOK_HOLD),)
            held = {s: S.base_held(markets[s], S.core_signal(markets[s], core, markets), 1, 0, 0, None) for s in markets}
            res = judge(markets, G, 'all', held)
            gr = gross(markets, G, 'all', held)
            events = sum(int(np.count_nonzero(markets[s].cache[('cdl', pat, tf)][0])) for s in markets)
            res.update(pattern=name, tf=S.CDL_TF[tf], events=events, gross=round(yearly(gr), 2), grossSharpe=round(sharpe(gr), 2))
            book.append(res)
            log(f"textbook {name:9s} {S.CDL_TF[tf]}: {events} patterns · before costs {res['gross']:+.1f}%/yr (Sharpe {res['grossSharpe']:+.2f}) · "
                f"after {res['net']:+.1f}%/yr (Sharpe {res['sharpe']:+.2f}) · check t {res['tC']:+.2f} · final t {res['tF']:+.2f} · {'PASS' if res['pass'] else 'no'}")

    # ---- 2. the same patterns through the sieves of the standing search, with all its filters
    totals = {'tested': 0, 's1': 0, 's2': 0, 's3': 0, 'promising': 0}
    finalists = []
    for pat in PATTERNS:
        for tf in range(1 if QUICK else 3):
            for hold in HOLDS:
                core = (('cdl', pat, tf, hold),)
                tested, _, rows = S.scan(markets, G, core, 'A')
                stamp = time.strftime('%Y-%m-%d %H:%M', time.gmtime())
                totals['tested'] += sum(tested.values())
                totals['s1'] += len(rows)
                totals['s2'] += sum(1 for r in rows if r['stage'] >= 2)
                totals['s3'] += sum(1 for r in rows if r['stage'] >= 3)
                with open(CANDIDATES, 'a', encoding='utf-8') as f:
                    for r in rows:
                        if r['trC'] >= S.MIN_TRADES[1] and r['tC'] >= S.POTENTIAL:
                            totals['promising'] += 1
                            f.write(json.dumps({'found': stamp, 'level': 'A', 'core': core, 'scope': r['scope'], 'dir': r['dir'], 'trend': r['trend'], 'side': r['side'],
                                                'win': r['win'], 'vol': r['vol'], 'wd': r['wd'], 'tS': r['tS'], 'tC': round(r['tC'], 3)}, separators=(',', ':')) + '\n')
                for r in rows:
                    if r['stage'] >= 3:
                        finalists.append({'rule': S.rule_text(core, r, 'nl'), 'tS': r['tS'], 'tC': round(r['tC'], 2), 'tF': round(r['tF'], 2)})
                log(f"sieves {S.core_text(core, 'en')}: {sum(tested.values())} rules · sieve 1 {len(rows)} · sieve 2 {sum(1 for r in rows if r['stage'] >= 2)} · "
                    f"all {sum(1 for r in rows if r['stage'] >= 3)}")
    luck1 = totals['tested'] * S.chance(S.LEVELS['A'][0])
    log(f"sieves in all: {totals['tested']} rules · sieve 1 {totals['s1']} (luck alone {luck1:.0f}) · sieve 2 {totals['s2']} · all three {totals['s3']} · "
        f"{totals['promising']} promising rules handed to the refining lane")

    # ---- 3. a model that learns candle shapes
    cells = learned(markets, G, log)
    model_pass = [(tf, g) for tf in ('H1', 'H4') for g in GROUPS3 if all(c['pass'] for c in cells if c['tf'] == tf and c['group'] == g)]

    book_pass = [b for b in book if b['pass']]
    ok = bool(book_pass or finalists or model_pass)
    best = max(book, key=lambda b: b['gross'])
    best_model = max(cells, key=lambda c: c['grossNew'])
    nl_names = {k: v for k, v in S.CDL_NL.items()}
    print('RESULT ' + json.dumps({
        'verdict': 'pass' if ok else 'fail',
        'headline': {
            'nl': (f"Kaarspatronen: {len(book_pass)} van de 30 boekpatronen haalt de lat, {len(finalists)} van {str(format(totals['tested'], ',')).replace(',', '.')} varianten komt door alle drie de zeven, "
                   f"en het leermodel haalt de lat in {len(model_pass)} van de 6 cellen. Beste boekpatroon vóór kosten: {nl_names[best['pattern']]} op {best['tf']} "
                   f"({best['gross']:+.1f}% per jaar, na kosten {best['net']:+.1f}%). Beste leermodel op ongeziene jaren: {best_model['grossNew']:+.1f}% per jaar vóór kosten, {best_model['netNew']:+.1f}% na kosten."
                   ),
            'en': (f"Candlestick patterns: {len(book_pass)} of 30 textbook patterns reach the bar, {len(finalists)} of {totals['tested']:,} variants clear all three sieves, "
                   f"and the learning model reaches the bar in {len(model_pass)} of 6 cells. Best textbook pattern before costs: {S.CDL_EN[best['pattern']]} on {best['tf']} "
                   f"({best['gross']:+.1f}% a year, after costs {best['net']:+.1f}%). Best model on unseen years: {best_model['grossNew']:+.1f}% a year before costs, {best_model['netNew']:+.1f}% after costs."),
        },
        'numbers': {'book': book, 'sieves': totals, 'finalists': finalists[:20], 'model': cells},
    }))


if __name__ == '__main__':
    main(*sys.argv[1:6])
