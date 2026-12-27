#!/usr/bin/env python3
"""
The research lab: runs experiments around the clock next to the bot, in two lanes at once.

    python3 runner.py            (on the server, as the systemd service neonfx-research)

- Lane 1, the main search (search.py): never stops; it works through its fixed list of rules in
  slices of a few hours and keeps its place in search-state.json.
- Lane 2: a test from the queue when there is one; otherwise refining the promising rules the
  search wrote down (search.py --refine); otherwise the same search and refining on placebo
  prices, the yardstick for luck. Plans and bars of all of it are in README.md.
- A job is a JSON file in queue/: {"id", "title": {"nl", "en"}, "script", "args", "env": {...}}.
  Jobs run in file-name order in the research Docker image, at low priority. A job's
  plan and bar belong in README.md before its file is put in the queue.
- A script ends with a line "RESULT {json}" (verdict, headline, numbers). The runner keeps it in
  results.json and moves the job file to done/.
- Every night it files the newest hourly bars of the bot's own broker feed in live/hourly/, read
  from the bot's API on this machine: prices no model in this folder has seen. It stops asking at
  the start of the final test (cutoff.py), and no experiment has a network.
- After every step it writes the journal the terminal shows to the bot's data folder:
  journal.json (the tests done by hand), results.json (what the queue finished), what is running
  and what waits.

Standard library only: it runs on the host, the experiments run in Docker.
"""
import csv
import glob
import json
import math
import os
import subprocess
import time
import urllib.request
from datetime import datetime, timezone

from cutoff import prices_closed

BASE = os.environ.get('RESEARCH_DIR', '/opt/neonfx-research')
BOT_DATA = os.environ.get('BOT_DATA', '/opt/neonfx/data')
BOT_URL = os.environ.get('BOT_URL', 'http://127.0.0.1:8787')
OUT = os.path.join(BOT_DATA, 'research.json')
IMAGE = 'neonfx-research'
ARCHIVE_HOUR_UTC = 2
STARTED = int(time.time() * 1000)
DATA_ARGS = 'icm/hourly icm/spreads.json mkt/hourly mkt/spreads.json rates'
LANE_CPUS = os.environ.get('LANE_CPUS', '0.8')       # each lane: part of one processor, below the bot
LANE_MEMORY = os.environ.get('LANE_MEMORY', '1400m')
LEVEL_T = {'A': (3.0, 2.5, 2.5), 'B': (3.5, 3.0, 2.5), 'C': (4.0, 3.0, 3.0)}   # as in search.py
REFINE_T = 3.0
PLACEBO = 1


def now_ms():
    return int(time.time() * 1000)


def read_json(path, default):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def queue():
    jobs = []
    for path in sorted(glob.glob(os.path.join(BASE, 'queue', '*.json'))):
        job = read_json(path, None)
        if isinstance(job, dict) and job.get('id') and job.get('script'):
            job['_path'] = path
            jobs.append(job)
    return jobs


def last_line(path):
    try:
        with open(path, 'rb') as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 4000))
            lines = [x for x in f.read().decode('utf-8', 'replace').splitlines() if x.strip() and 'Warning' not in x]
        return lines[-1][:200] if lines else ''
    except OSError:
        return ''


LANES = {'search': None, 'deep': None}   # what each lane runs: {'kind', 'proc', 'job', 'since'}


def publish(running=None, archive=None):
    """The journal for the terminal: newest first, with what the two lanes are doing."""
    state = read_json(os.path.join(BASE, 'runner-state.json'), {})
    if archive is not None:
        state['archive'] = archive
        write_json(os.path.join(BASE, 'runner-state.json'), state)
    entries = read_json(os.path.join(BASE, 'journal.json'), []) + read_json(os.path.join(BASE, 'results.json'), [])
    waiting = [j for j in queue() if not running or j['id'] != running['id']]
    for j in waiting:
        entries.append({'id': j['id'], 'date': '', 'verdict': 'queued', 'title': j.get('title', {}), 'headline': j.get('question', {})})
    if running:
        entries.append({'id': running['id'], 'date': datetime.now(timezone.utc).strftime('%Y-%m-%d'), 'verdict': 'running',
                        'title': running.get('title', {}), 'headline': running.get('question', {})})
    write_json(OUT, {
        'updated': now_ms(),
        'runner': {'since': STARTED, 'job': ({'id': running['id'], 'title': running.get('title', {}), 'started': running['_started'],
                                              'line': last_line(os.path.join(BASE, f"{running['id']}.log"))} if running else None),
                   'waiting': len(waiting)},
        'archive': state.get('archive'),
        'lanes': {k: ({'kind': v['kind'], 'since': v['since']} if v else None) for k, v in LANES.items()},
        'search': search_summary('search-state.json'),
        'deep': dict(refine_summary('refine-state.json') or {}, waiting=waiting_candidates('search-state-candidates.jsonl', 'refine-state.json')),
        'placebo': {'search': search_summary(f'calib/placebo-{PLACEBO}.json'), 'refine': refine_summary(f'calib/placebo-{PLACEBO}-refine.json')},
        'entries': entries[::-1],
    })


def container(name, command, log_path, env=None, append=False):
    """Starts one experiment in the research image, at low priority and without a network; returns the running process."""
    subprocess.run(['docker', 'rm', '-f', name], capture_output=True)
    cmd = ['docker', 'run', '--rm', '--name', name, '--network', 'none', '--cpus', LANE_CPUS, '--cpu-shares', '256', '--memory', LANE_MEMORY]
    for k, v in (env or {}).items():
        cmd += ['-e', f'{k}={v}']
    cmd += ['-v', f'{BASE}:/work', '-w', '/work', IMAGE, 'sh', '-c', command]
    if append and os.path.exists(log_path) and os.path.getsize(log_path) > 5_000_000:
        os.replace(log_path, log_path + '.old')
    log = open(log_path, 'a' if append else 'w')
    proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
    log.close()
    return proc


def start_job(job):
    job['_started'] = now_ms()
    return container(f"neonfx-research-{job['id']}", f"python -u -W ignore {job['script']} {job.get('args', '')}",
                     os.path.join(BASE, f"{job['id']}.log"), job.get('env'))


def finish_job(job, proc):
    """A queued experiment ended: its outcome goes to results.json and the job file to done/."""
    log_path = os.path.join(BASE, f"{job['id']}.log")
    result = None
    try:
        with open(log_path, encoding='utf-8', errors='replace') as f:
            for line in f:
                if line.startswith('RESULT '):
                    result = json.loads(line[7:])
    except (OSError, ValueError):
        result = None
    entry = {'id': job['id'], 'date': datetime.now(timezone.utc).strftime('%Y-%m-%d'), 'title': job.get('title', {}),
             'started': job['_started'], 'finished': now_ms(), 'log': os.path.basename(log_path)}
    if result and proc.returncode == 0:
        entry.update(verdict='pass' if result.get('verdict') == 'pass' else 'none', headline=result.get('headline', {}), numbers=result.get('numbers', {}))
    else:
        entry.update(verdict='error', headline={'nl': 'De test is vastgelopen; het logboek op de server zegt waarom.',
                                                'en': 'The test stopped with an error; the log on the server says why.'})
    results = [r for r in read_json(os.path.join(BASE, 'results.json'), []) if r.get('id') != job['id']] + [entry]
    write_json(os.path.join(BASE, 'results.json'), results)
    os.makedirs(os.path.join(BASE, 'done'), exist_ok=True)
    if os.path.exists(job['_path']):
        os.replace(job['_path'], os.path.join(BASE, 'done', os.path.basename(job['_path'])))


def chance(t):
    return 0.5 * math.erfc(t / math.sqrt(2))


def family(core):
    return '+'.join(sorted(s[0] for s in core))


def waiting_candidates(cand_file, refine_state):
    """How many promising rules the refining lane has not done yet (same key as search.py)."""
    done = read_json(os.path.join(BASE, refine_state), {}).get('done', {})
    keys = set()
    try:
        with open(os.path.join(BASE, cand_file), encoding='utf-8') as f:
            for line in f:
                try:
                    c = json.loads(line)
                except ValueError:
                    continue
                k = f"{family(c['core'])}|{c['scope']}|{c['dir']}|{c['side']}"
                if k not in done:
                    keys.add(k)
    except OSError:
        pass
    return len(keys)


def search_summary(state_file):
    st = read_json(os.path.join(BASE, state_file), {})
    if not st:
        return None
    levels = {}
    for lv, row in (st.get('levels') or {}).items():
        t1, t2, t3 = LEVEL_T[lv]
        levels[lv] = dict(row, size=(st.get('sizes') or {}).get(lv), luck1=round(row['tested'] * chance(t1), 1),
                          luck2=round(row['s1'] * chance(t2), 2), luck3=round(row['s2'] * chance(t3), 3))
    return {'level': st.get('level'), 'pos': st.get('pos', 0), 'size': (st.get('sizes') or {}).get(st.get('level')), 'now': st.get('now'),
            'rate': st.get('rate'), 'seconds': st.get('seconds'), 'started': st.get('started'), 'updated': st.get('updated'),
            'promising': st.get('promising', 0), 'levels': levels, 'done': st.get('done', False),
            'finalists': st.get('finalists', [])[-20:], 'second': st.get('second', [])[-8:]}


def refine_summary(state_file):
    st = read_json(os.path.join(BASE, state_file), {})
    if not st:
        return None
    keep = ('date', 'from', 'to', 'scope', 'tStart', 'tTrain', 'plateau', 'steps', 'tried', 'tF', 'shF', 'verdict')
    return {'now': st.get('now'), 'counts': st.get('counts', {}), 'looked': st.get('looked', 0),
            'luck': round(st.get('looked', 0) * chance(REFINE_T), 3), 'updated': st.get('updated'),
            'results': [{k: r.get(k) for k in keep} for r in st.get('results', [])[-12:]][::-1],
            'candidates': [{k: r.get(k) for k in keep} for r in st.get('candidates', [])][::-1]}


def archive_bars():
    """Files the bot's newest hourly bars (its broker's prices) per pair; returns a summary or None."""
    if prices_closed():
        return None          # from here on they belong to the final test: not even asked for
    try:
        with open(os.path.join(BOT_DATA, 'neonfx-token.txt')) as f:
            token = f.read().strip()
        rq = urllib.request.Request(BOT_URL + '/api/market', headers={'x-neonfx-token': token})
        with urllib.request.urlopen(rq, timeout=60) as r:
            dump = json.load(r)
    except (OSError, ValueError):
        return None
    if prices_closed() or not dump.get('real'):
        return None          # an answer that came in too late; simulated prices are not worth keeping
    folder = os.path.join(BASE, 'live', 'hourly')
    os.makedirs(folder, exist_ok=True)
    total, first, last = 0, None, None
    for sym, tf in (dump.get('candles') or {}).items():
        rows = {}
        path = os.path.join(folder, f'{sym}_H1.csv')
        if os.path.exists(path):
            with open(path, newline='') as f:
                for row in csv.reader(f):
                    if row and row[0].isdigit():
                        rows[int(row[0])] = row
        for c in (tf.get('H1') or [])[:-1]:          # the last bar is still forming
            rows[int(c[0] // 1000)] = [int(c[0] // 1000)] + [repr(float(x)) for x in c[1:5]]
        with open(path, 'w', newline='') as f:
            w = csv.writer(f)
            w.writerow(['time', 'open', 'high', 'low', 'close'])
            for t in sorted(rows):
                w.writerow(rows[t])
        if rows:
            total += len(rows)
            first = min(first or min(rows), min(rows))
            last = max(last or max(rows), max(rows))
    return {'feed': dump.get('label', ''), 'pairs': len(dump.get('candles') or {}), 'bars': total, 'from': first, 'to': last, 'at': now_ms()}


def next_search():
    """Lane 1: the next slice of the main search, unless its whole list is done."""
    if read_json(os.path.join(BASE, 'search-state.json'), {}).get('done'):
        return None
    cmd = f'python -u -W ignore search.py {DATA_ARGS} --state search-state.json --minutes 240'
    return {'kind': 'search', 'proc': container('neonfx-research-search', cmd, os.path.join(BASE, 'search.log'), append=True), 'job': None, 'since': now_ms()}


def next_deep():
    """Lane 2: a queued test; else refining; else the placebo yardstick; else nothing."""
    jobs = queue()
    if jobs:
        job = jobs[0]
        return {'kind': 'job', 'proc': start_job(job), 'job': job, 'since': now_ms()}
    log = os.path.join(BASE, 'refine.log')
    if waiting_candidates('search-state-candidates.jsonl', 'refine-state.json'):
        cmd = f'python -u -W ignore search.py {DATA_ARGS} --refine --state refine-state.json --candidates search-state-candidates.jsonl --minutes 60'
        return {'kind': 'refine', 'proc': container('neonfx-research-deep', cmd, log, append=True), 'job': None, 'since': now_ms()}
    os.makedirs(os.path.join(BASE, 'calib'), exist_ok=True)
    base = f'calib/placebo-{PLACEBO}'
    if not read_json(os.path.join(BASE, base + '.json'), {}).get('done'):
        cmd = f'python -u -W ignore search.py {DATA_ARGS} --placebo {PLACEBO} --only 20 --state {base}.json --minutes 120'
        return {'kind': 'placebo', 'proc': container('neonfx-research-deep', cmd, os.path.join(BASE, 'placebo.log'), append=True), 'job': None, 'since': now_ms()}
    if waiting_candidates(base + '-candidates.jsonl', base + '-refine.json'):
        cmd = (f'python -u -W ignore search.py {DATA_ARGS} --refine --placebo {PLACEBO} --state {base}-refine.json '
               f'--candidates {base}-candidates.jsonl --minutes 60')
        return {'kind': 'placebo', 'proc': container('neonfx-research-deep', cmd, os.path.join(BASE, 'placebo.log'), append=True), 'job': None, 'since': now_ms()}
    return None


def main():
    os.makedirs(os.path.join(BASE, 'queue'), exist_ok=True)
    archived_day = None
    idle_until = {'search': 0, 'deep': 0}
    publish()
    while True:
        for lane, starter in (('search', next_search), ('deep', next_deep)):
            cur = LANES[lane]
            if cur and cur['proc'].poll() is None:
                continue
            if cur and cur['kind'] == 'job':
                finish_job(cur['job'], cur['proc'])
            if cur and cur['proc'].returncode not in (0, None) and cur['kind'] != 'job':
                idle_until[lane] = time.time() + 300          # it stopped with an error: wait before trying again
            LANES[lane] = None
            if time.time() >= idle_until[lane]:
                LANES[lane] = starter()
                if LANES[lane] is None:
                    idle_until[lane] = time.time() + 600
        today = datetime.now(timezone.utc)
        if archived_day != today.date() and (today.hour >= ARCHIVE_HOUR_UTC or archived_day is None):
            summary = archive_bars()
            if summary:
                archived_day = today.date()
            deep = LANES['deep']
            publish(running=deep['job'] if deep and deep['kind'] == 'job' else None, archive=summary)
        else:
            deep = LANES['deep']
            publish(running=deep['job'] if deep and deep['kind'] == 'job' else None)
        time.sleep(20)


if __name__ == '__main__':
    main()
