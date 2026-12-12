"""Offline public evidence. Do not import any of this into serving storage."""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile

import pyarrow.parquet as pq

import learn
from sources import MANIFEST, SOURCES, files

COLUMNS = {
    'nebius': ['repo', 'instance_id', 'trajectory_id', 'resolved', 'trajectory'],
    'nvidia': ['repo', 'instance_id', 'trajectory_id', 'resolved', 'language', 'messages'],
    'orchard': ['metadata', 'messages'],
}
LANGUAGES = {'ts', 'js', 'python', 'cpp', 'c', 'java', 'go', 'rust', 'php'}
SHELL = {'execute_bash', 'terminal', 'bash', 'Bash'}
FOOTER = re.compile(r'(?:^|\n)\[Command finished with exit code ([0-9]{1,3})\]\s*\Z')
TEST = re.compile(r'^(?:(?:python3? -m )?pytest|(?:npm|pnpm|yarn) (?:run )?test|node --test|go test|cargo test|dotnet test)(?: |$)')
BUILD = re.compile(r'^(?:(?:npm|pnpm|yarn) run build|go build|cargo build|dotnet build|make)(?: |$)')


def fingerprint(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def identity(source, row):
    if source == 'orchard':
        data = json.loads(row['metadata'])
        sid = json.dumps([data['instance_id'], data['source'], data['model'], data['sample_idx']])
        label = {'resolved': 1, 'unresolved': 0}.get(data['verify_status'])
    else:
        data = row
        sid = row['trajectory_id']
        label = row['resolved'] if row['resolved'] in (0, 1) else None
    if not all(isinstance(i, str) and i.strip() for i in (data['repo'], data['instance_id'], sid)):
        raise ValueError('Missing trajectory identity')
    repo = data['repo'].strip().lower()
    if source == 'orchard' and '/' not in repo:
        if data['source'] == 'scaleswe-M2.5':
            if repo.count('_') != 1 or not re.fullmatch(re.escape(repo)+r'_pr\d+', data['instance_id'].lower()):
                raise ValueError('Ambiguous Scale-SWE repository')
            repo = repo.replace('_','/')
        else:
            repo = repo.replace('__', '/', 1)
    if not re.fullmatch(r'[^/]+/[^/]+', repo):
        raise ValueError('Unknown repository format')
    lang = data.get('language')
    return dict(source=source, repo=learn.digest(repo), task=learn.digest(repo+'|'+data['instance_id'].lower()),
                session=learn.digest(source+'|'+sid), resolved=label, language=lang if lang in LANGUAGES else 'unknown')


def arguments(fn):
    args = fn.get('arguments')
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except (ValueError, RecursionError):
            return {}
    return args if isinstance(args, dict) else {}


def action(fn, indices):
    name = fn.get('name')
    if name in SHELL:
        command = arguments(fn).get('command')
        if not isinstance(command, str) or not command.strip():
            return 'shell', 0
        # The opaque ordinal captures exact repeats inside one session only.
        ident = indices.setdefault(command, len(indices)+1)
        cmd = command.strip()
        if not re.search(r'[\n\r;&|<>$\x60]', cmd):
            if TEST.match(cmd):
                return 'test', ident
            if BUILD.match(cmd):
                return 'build', ident
        return 'shell', ident
    if name in ('file_editor', 'str_replace_editor'):
        op = arguments(fn).get('command')
        return {'view': 'read', 'str_replace': 'edit'}.get(op, 'other'), 0
    return {'Read': 'read', 'Edit': 'edit', 'Write': 'write', 'finish': 'finish'}.get(name, 'other'), 0


def trace(source, messages, stats):
    calls = Counter(c.get('id') for m in messages for c in m.get('tool_calls') or [])
    replies = Counter(m.get('tool_call_id') for m in messages if m['role'] == 'tool')
    indices, steps, editor = {}, [], []
    for i, msg in enumerate(messages):
        if source == 'nebius':
            # Keep interruptions. Never join a view across another tool or a user turn.
            if msg['role'] == 'tool':
                text = msg.get('content') or ''
                if text.startswith('ERROR:'):
                    text = text[6:].lstrip()
                editor.append(dict(role='tool', tool_call_ids=[msg.get('tool_call_id')],
                                   content='OBSERVATION:\n'+text if msg.get('name') == 'str_replace_editor' else ''))
            else:
                editor.append(msg)
        if msg['role'] != 'assistant':
            continue
        batch = msg.get('tool_calls') or []
        following = messages[i+1] if i+1 < len(messages) else {}
        for call in batch:
            key = call.get('id')
            fn = call.get('function') or {}
            kind, ordinal = action(fn, indices)
            result = 'unknown'
            matched = (source != 'nvidia' and len(batch) == 1 and isinstance(key, str) and key
                       and calls[key] == replies[key] == 1 and following.get('role') == 'tool'
                       and following.get('tool_call_id') == key
                       and (source != 'nebius' or following.get('name') == fn.get('name')))
            if matched:
                stats['paired'] += 1
                if fn.get('name') in SHELL:
                    match = FOOTER.search(following.get('content') or '')
                    if match and int(match[1]) <= 255:
                        result = 'zero' if int(match[1]) == 0 else 'nonzero'
            stats[kind] += 1
            stats['exit_' + result] += 1
            steps.append([kind, ordinal, result])
    # Separate labels for literal replacement. The global resolved bit never
    # participates. Other sources use incompatible editor output formats.
    return steps, list(learn.extract(editor, stats)) if editor else []


def partition(job):
    source, path, group, part = job
    stats = Counter()
    reader = pq.ParquetFile(path)
    with part.open('w') as stream:
        for batch in reader.iter_batches(batch_size=24, columns=COLUMNS[source],
                                         row_groups=[group], use_threads=False):
            for row in batch.to_pylist():
                stats['rows'] += 1
                rec = identity(source, row)
                messages = row['trajectory' if source == 'nebius' else 'messages']
                rec['steps'], rec['edits'] = trace(source, messages, stats)
                stream.write(json.dumps(rec, separators=(',', ':'))+'\n')
    return source, part, stats


def partitions(root, out):
    jobs = []
    for source, path in files(root):
        for group in range(pq.ParquetFile(path).metadata.num_row_groups):
            jobs.append((source, path, group, out/f'{path.stem}-{group}.tmp'))
    # Reduce in manifest order even when workers finish out of order.
    with ProcessPoolExecutor(max_workers=4) as pool:
        yield from pool.map(partition, jobs)


def build(root, out):
    seen, known_repos = set(), set()
    totals = {s: Counter() for s in SOURCES}
    projects = defaultdict(set)
    pairs = defaultdict(dict)
    votes = {}
    with (out/'sessions.jsonl').open('w') as stream:
        for source, part, counts in partitions(root, out):
            stats = totals[source]
            stats.update(counts)
            with part.open() as records:
                for line in records:
                    rec = json.loads(line)
                    if rec['session'] in seen:
                        raise ValueError('Duplicate session identity')
                    seen.add(rec['session'])
                    projects[source].add(rec['repo'])
                    if source != 'orchard':
                        known_repos.add(rec['repo'])
                    rec['split'] = ('overlap' if rec['repo'] in known_repos else 'external') if source == 'orchard' else (
                        'test' if int(rec['repo'][:8], 16) % 5 == 0 else
                        'validation' if int(rec['repo'][:8], 16) % 5 == 1 else 'train')
                    stats['split_' + rec['split']] += 1
                    outcome = rec['resolved']
                    stats[{1:'resolved', 0:'unresolved', None:'ungraded'}[outcome]] += 1
                    if outcome is not None:
                        pairs[(source, rec['task'])].setdefault(outcome, rec['session'])
                    for anchor, code, result in rec['edits']:
                        votes.setdefault((anchor, code), (rec['repo'], anchor, code, result))
                    stream.write(json.dumps(rec, separators=(',', ':'))+'\n')
            part.unlink()
            print(part.name, stats['rows'], flush=True)
    with (out/'contrasts.jsonl').open('w') as stream:
        for (source, task), pair in sorted(pairs.items()):
            if len(pair) == 2:
                totals[source]['mixed_tasks'] += 1
                stream.write(json.dumps(dict(source=source, task=task, resolved=pair[1], unresolved=pair[0]))+'\n')
    for name, stats in totals.items():
        stats['repos'] = len(projects[name])
        if not stats['resolved'] or not stats['unresolved']:
            raise ValueError('Missing outcome class')
    if totals['nvidia']['paired'] or not totals['nebius']['edited'] or not totals['nebius']['exit_nonzero']:
        raise ValueError('Missing evidence or invalid pairing')
    return dict(version=1, sources=totals, records=len(seen),
                frozen_editor=learn.evaluate(votes.values(), ['absent','ambiguous']),
                repo_intersection=len(projects['nebius'] & projects['nvidia']),
                external_repos=len(projects['orchard'] - known_repos),
                provenance=provenance(out), production_eligible=False)


def provenance(out):
    inputs = [MANIFEST, Path(__file__), Path(learn.__file__), MANIFEST.with_name('sources.py')]
    return {p.name: fingerprint(p) for p in inputs + [out/'sessions.jsonl', out/'contrasts.jsonl']}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('root', type=Path)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--replay', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    dest = args.root/'normalized'
    if args.check or args.replay:
        report = json.loads((dest/'report.json').read_text())
        if report['provenance'] != provenance(dest) or report['production_eligible'] is not False:
            raise ValueError('Stale build or damaged normalized files')
    if not args.check or args.replay:
        with tempfile.TemporaryDirectory(dir=args.root) as temp:
            out = Path(temp)/'build'
            out.mkdir()
            fresh = build(args.root, out)
            if args.replay:
                if report != fresh:
                    raise ValueError('Reproduction failed')
            else:
                report = fresh
                (out/'report.json').write_text(json.dumps(report, sort_keys=True, indent=2)+'\n')
                out.rename(dest)
    print(json.dumps(report, sort_keys=True))


if __name__ == '__main__':
    main()
