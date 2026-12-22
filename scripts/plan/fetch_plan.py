#!/usr/bin/env python3
"""Fetch the source files named in work/scout/asset-plan.json.

Usage (from the project root):
  python3 -I scripts/plan/fetch_plan.py --priority first            # the first scene's assets
  python3 -I scripts/plan/fetch_plan.py --priority first,next       # plus the second wave
  python3 -I scripts/plan/fetch_plan.py --keys tree-linden,tree-oak # only these plan entries
  python3 -I scripts/plan/fetch_plan.py --priority first --dry-run  # list what would be fetched

Every file goes to work/assets-src/<plan key>/<file name>. A file the plan already locates on disk
(its "on_disk" path) with the right size is left where it is and only recorded. Nothing is
unpacked and nothing downloaded is executed: this script only writes bytes and checks their size
and, where the plan gives one, their MD5. The result is work/assets-src/fetch-report.json.

Downloads use curl with a generic User-Agent, follow redirects, resume partial files and retry.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
PLAN = os.path.join(ROOT, 'work', 'scout', 'asset-plan.json')
OUT = os.path.join(ROOT, 'work', 'assets-src')
USER_AGENT = 'Mozilla/5.0 (Macintosh) asset-fetch'


def safe_name(url: str, index: int) -> str:
    parsed = urllib.parse.urlparse(url)
    name = os.path.basename(parsed.path)
    query = urllib.parse.parse_qs(parsed.query)
    if 'file' in query and query['file'][0]:
        name = os.path.basename(query['file'][0])
    name = re.sub(r'[^A-Za-z0-9._+-]', '_', urllib.parse.unquote(name))
    if not name or name in ('.', '..'):
        name = 'file-%d-%s' % (index, hashlib.sha1(url.encode()).hexdigest()[:10])
    return name


def md5_of(path: str) -> str:
    digest = hashlib.md5()
    with open(path, 'rb') as handle:
        for block in iter(lambda: handle.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def verify(path: str, expected_bytes, expected_md5) -> tuple[bool, str]:
    if not os.path.isfile(path):
        return False, 'missing'
    size = os.path.getsize(path)
    if isinstance(expected_bytes, int) and expected_bytes > 0 and size != expected_bytes:
        return False, 'size %d, plan says %d' % (size, expected_bytes)
    if size == 0:
        return False, 'empty'
    if expected_md5:
        actual = md5_of(path)
        if actual != expected_md5:
            return False, 'md5 %s, plan says %s' % (actual, expected_md5)
    return True, 'ok'


def fetch(job: dict) -> dict:
    result = dict(job)
    started = time.time()
    on_disk = job.get('on_disk')
    if on_disk:
        candidate = on_disk if os.path.isabs(on_disk) else os.path.join(ROOT, on_disk)
        ok, why = verify(candidate, job.get('bytes'), None)
        if ok:
            result.update(status='already-on-disk', path=os.path.relpath(candidate, ROOT), seconds=0)
            return result
    target = job['target']
    ok, why = verify(target, job.get('bytes'), job.get('md5'))
    if ok:
        result.update(status='already-fetched', path=os.path.relpath(target, ROOT), seconds=0)
        return result
    os.makedirs(os.path.dirname(target), exist_ok=True)
    partial = target + '.part'
    command = [
        'curl', '--location', '--fail', '--silent', '--show-error',
        '--retry', '4', '--retry-delay', '5', '--retry-connrefused',
        '--connect-timeout', '30', '--continue-at', '-',
        '--user-agent', USER_AGENT, '--output', partial, job['url'],
    ]
    run = subprocess.run(command, capture_output=True, text=True)
    if run.returncode != 0 and os.path.isfile(partial) and isinstance(job.get('bytes'), int) and os.path.getsize(partial) == job['bytes']:
        run_ok = True  # curl reports 416 when a resumed file was already complete
    else:
        run_ok = run.returncode == 0
    if not run_ok:
        result.update(status='failed', error=(run.stderr or '').strip()[-300:], seconds=round(time.time() - started, 1))
        return result
    ok, why = verify(partial, job.get('bytes'), job.get('md5'))
    if not ok and 'size' in why:
        # some hosts report a different length to HEAD than they serve: keep the file, flag it
        os.replace(partial, target)
        result.update(status='fetched-size-differs', note=why, path=os.path.relpath(target, ROOT), seconds=round(time.time() - started, 1))
        return result
    if not ok:
        result.update(status='failed', error=why, seconds=round(time.time() - started, 1))
        return result
    os.replace(partial, target)
    result.update(status='fetched', path=os.path.relpath(target, ROOT), seconds=round(time.time() - started, 1))
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--priority', default='first')
    parser.add_argument('--keys', default='')
    parser.add_argument('--jobs', type=int, default=4)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()

    with open(PLAN, 'r', encoding='utf-8') as handle:
        plan = json.load(handle)
    priorities = {p.strip() for p in args.priority.split(',') if p.strip()}
    keys = {k.strip() for k in args.keys.split(',') if k.strip()}

    jobs = []
    for asset in plan['assets']:
        key = asset.get('key') or asset.get('asset')
        if keys:
            if key not in keys:
                continue
        elif asset.get('priority') not in priorities:
            continue
        folder = os.path.join(OUT, re.sub(r'[^A-Za-z0-9._+-]', '_', str(key)))
        used = set()
        for index, entry in enumerate(asset.get('files') or []):
            url = entry.get('url')
            if not url:
                continue
            name = safe_name(url, index)
            if name in used:
                stem, ext = os.path.splitext(name)
                name = '%s-%d%s' % (stem, index, ext)
            used.add(name)
            jobs.append({
                'key': key, 'asset': asset.get('asset'), 'priority': asset.get('priority'), 'url': url,
                'bytes': entry.get('bytes'), 'md5': entry.get('md5'), 'on_disk': entry.get('on_disk'),
                'what': entry.get('what'), 'target': os.path.join(folder, name),
            })

    total = sum(j['bytes'] for j in jobs if isinstance(j.get('bytes'), int))
    print('%d files in %d plan entries, %.0f MB by the plan' % (len(jobs), len({j['key'] for j in jobs}), total / 1e6), flush=True)
    if args.dry_run:
        for job in jobs:
            print('%-28s %9s  %s' % (job['key'], job.get('bytes'), job['url']))
        return 0

    os.makedirs(OUT, exist_ok=True)
    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        for done, result in enumerate(pool.map(fetch, jobs), 1):
            results.append(result)
            if result['status'] in ('failed', 'fetched-size-differs') or done % 25 == 0 or done == len(jobs):
                print('[%d/%d] %s %s %s' % (done, len(jobs), result['status'], result['key'], result.get('error') or result.get('note') or ''), flush=True)

    for result in results:
        result['target'] = os.path.relpath(result['target'], ROOT)
    counts: dict[str, int] = {}
    for result in results:
        counts[result['status']] = counts.get(result['status'], 0) + 1
    report_path = os.path.join(OUT, 'fetch-report.json')
    previous = {}
    if os.path.isfile(report_path):
        try:
            with open(report_path, 'r', encoding='utf-8') as handle:
                previous = {r['url']: r for r in json.load(handle).get('files', [])}
        except (OSError, ValueError):
            previous = {}
    for result in results:
        previous[result['url']] = result
    with open(report_path, 'w', encoding='utf-8') as handle:
        json.dump({'written': time.strftime('%Y-%m-%d %H:%M'), 'counts_this_run': counts, 'files': list(previous.values())}, handle, indent=1)
    print('done:', json.dumps(counts), '| report', os.path.relpath(report_path, ROOT), flush=True)
    return 1 if counts.get('failed') else 0


if __name__ == '__main__':
    sys.exit(main())
