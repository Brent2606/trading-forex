#!/usr/bin/env python3
"""
The research queue: runs experiments around the clock, one at a time, next to the bot.

    python3 runner.py            (on the server, as the systemd service neonfx-research)

- A job is a JSON file in queue/: {"id", "title": {"nl", "en"}, "script", "args", "env": {...}}.
  Jobs run in file-name order in the research Docker image, on one CPU at low priority. A job's
  plan and bar belong in README.md before its file is put in the queue.
- A script ends with a line "RESULT {json}" (verdict, headline, numbers). The runner keeps it in
  results.json and moves the job file to done/.
- Every night it files the newest hourly bars of the bot's own broker feed in live/hourly/, read
  from the bot's API on this machine: prices no model in this folder has seen.
- After every step it writes the journal the terminal shows to the bot's data folder:
  journal.json (the tests done by hand), results.json (what the queue finished), what is running
  and what waits.

Standard library only: it runs on the host, the experiments run in Docker.
"""
import csv
import glob
import json
import os
import subprocess
import time
import urllib.request
from datetime import datetime, timezone

BASE = os.environ.get('RESEARCH_DIR', '/opt/neonfx-research')
BOT_DATA = os.environ.get('BOT_DATA', '/opt/neonfx/data')
BOT_URL = os.environ.get('BOT_URL', 'http://127.0.0.1:8787')
OUT = os.path.join(BOT_DATA, 'research.json')
IMAGE = 'neonfx-research'
ARCHIVE_HOUR_UTC = 2
STARTED = int(time.time() * 1000)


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


def publish(running=None, archive=None):
    """The journal for the terminal: newest first."""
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
        'entries': entries[::-1],
    })


def run(job):
    """One experiment in the research image; its outcome goes to results.json."""
    job['_started'] = now_ms()
    log_path = os.path.join(BASE, f"{job['id']}.log")
    name = f"neonfx-research-{job['id']}"
    subprocess.run(['docker', 'rm', '-f', name], capture_output=True)
    cmd = ['docker', 'run', '--rm', '--name', name, '--cpus', '1', '--cpu-shares', '256']
    for k, v in (job.get('env') or {}).items():
        cmd += ['-e', f'{k}={v}']
    cmd += ['-v', f'{BASE}:/work', '-w', '/work', IMAGE, 'sh', '-c', f"python -u -W ignore {job['script']} {job.get('args', '')}"]
    with open(log_path, 'w') as log:
        proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
        while proc.poll() is None:
            publish(job)
            time.sleep(20)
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
    os.replace(job['_path'], os.path.join(BASE, 'done', os.path.basename(job['_path'])))


def archive_bars():
    """Files the bot's newest hourly bars (its broker's prices) per pair; returns a summary or None."""
    try:
        with open(os.path.join(BOT_DATA, 'neonfx-token.txt')) as f:
            token = f.read().strip()
        rq = urllib.request.Request(BOT_URL + '/api/market', headers={'x-neonfx-token': token})
        with urllib.request.urlopen(rq, timeout=60) as r:
            dump = json.load(r)
    except (OSError, ValueError):
        return None
    if not dump.get('real'):
        return None          # simulated prices are not worth keeping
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


def main():
    os.makedirs(os.path.join(BASE, 'queue'), exist_ok=True)
    archived_day = None
    publish()
    while True:
        jobs = queue()
        if jobs:
            run(jobs[0])
            publish()
            continue
        today = datetime.now(timezone.utc)
        if archived_day != today.date() and (today.hour >= ARCHIVE_HOUR_UTC or archived_day is None):
            summary = archive_bars()
            if summary:
                archived_day = today.date()
            publish(archive=summary)
        else:
            publish()
        time.sleep(60)


if __name__ == '__main__':
    main()
