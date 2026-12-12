"""Extract same-file edit outcomes and narrowly defined repair transitions."""
import argparse
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
import json
import os
from pathlib import Path
import tempfile

import pyarrow.parquet as pq

import learn
from normalize import fingerprint, identity, provenance
from sources import SOURCES, verify


def surrounds(old, new, longer, replacement):
    # Added context must be copied to both sides of the same substitution.
    if not old or len(longer) <= len(old) or longer.count(old) != 1:
        return False
    before, _, after = longer.partition(old)
    return before + new + after == replacement


def change(first, second):
    old, new = first
    anchor, update = second
    if not all(isinstance(x, str) for x in (old, new, anchor, update)):
        return 'other'
    if not old.strip() or not anchor.strip() or old == new or anchor == update:
        return 'other'
    if old == anchor:
        return 'unchanged' if new == update else 'other'
    if surrounds(old, new, anchor, update):
        return 'extend'
    if surrounds(anchor, update, old, new):
        return 'trim'
    if old.split() == anchor.split() and new == update:
        return 'spacing'
    return 'other'


def extract(messages):
    calls = Counter(c.get('id') for m in messages for c in m.get('tool_calls') or [])
    results = Counter(m.get('tool_call_id') for m in messages if m.get('role') == 'tool')
    views, rejected, events = {}, {}, []
    previous = None
    i = 0
    while i < len(messages):
        msg = messages[i]
        reply = messages[i+1] if i+1 < len(messages) else {}
        action = learn.parse_action(msg)
        if (not action or calls[action[0]] != 1 or results[action[0]] != 1 or
                reply.get('role') != 'tool' or reply.get('tool_call_id') != action[0] or
                reply.get('name') != 'str_replace_editor'):
            views.clear()
            rejected.clear()
            previous = None
            i += 1
            continue
        i += 2
        _, args = action
        path, op = args['path'], args.get('command')
        text = learn.result_text(reply)
        error = text.startswith('ERROR:')
        observation = 'OBSERVATION:\n' + (text[6:].lstrip() if error else text)
        if op == 'view':
            snapshot = None if error else learn.view(observation, args.get('view_range') is not None)
            views[path] = snapshot
            rejected.pop(path, None)
            if previous and snapshot and previous[0] == path and not previous[2]:
                previous = (path, previous[1], True)
            else:
                previous = None
            continue
        old = args.get('old_str')
        outcome = learn.label(observation)
        if (op != 'str_replace' or not isinstance(old, str) or not old or
                not outcome or error != (outcome != 'edited')):
            views.clear()
            rejected.clear()
            previous = None
            continue
        earlier, reason = rejected.get(path, (None, None))
        context = learn.feature(views.get(path), old, old == earlier)
        attempt = old, args.get('new_str')
        if previous and previous[0] == path:
            events[-1]['next'] = [change(previous[1], attempt), outcome, previous[2]]
        events.append(dict(anchor=learn.digest(' '.join(old.split())), context=context,
                           prior=reason if context == 'retry' else None, result=outcome, next=None))
        if outcome == 'edited':
            views.clear()
            rejected.clear()
            previous = None
        else:
            rejected[path] = old, outcome
            previous = path, attempt, False
    return events


def worker(job):
    path, group, part = job
    reader = pq.ParquetFile(path)
    with part.open('w') as f:
        for batch in reader.iter_batches(row_groups=[group], batch_size=24, use_threads=False,
                                         columns=['repo','trajectory_id','instance_id','resolved','trajectory']):
            for row in batch.to_pylist():
                sid = identity('nebius', row)['session']
                f.write(json.dumps([sid, extract(row['trajectory'])], separators=(',',':'))+'\n')
    return part


def source_info(root):
    normalized = root/'normalized'
    info = json.loads((normalized/'report.json').read_text())
    if info['provenance'] != provenance(normalized):
        raise ValueError('Normalized input mismatch')
    item = SOURCES['nebius']['files'][0]
    return dict(input=item['sha256'], sessions=info['provenance']['sessions.jsonl'],
                extractor=fingerprint(Path(__file__)))


def generate(root, out, info):
    path = root/'nebius-00.parquet'
    verify(path, SOURCES['nebius']['files'][0])
    jobs = [(path, g, out/f'{g}.tmp') for g in range(pq.ParquetFile(path).metadata.num_row_groups)]
    stats = Counter()
    target = out/'events.jsonl'
    with (root/'normalized/sessions.jsonl').open() as rows, target.open('w') as dest, ProcessPoolExecutor(max_workers=4) as pool:
        expected = (r for r in map(json.loads, rows) if r['source']=='nebius')
        for part in pool.map(worker, jobs):
            with part.open() as f:
                for line in f:
                    sid, events = json.loads(line)
                    rec = next(expected)
                    labels = [[e['anchor'],e['context'],e['result']] for e in events]
                    if rec['session'] != sid or labels != rec['edits']:
                        raise ValueError('Mismatch against W25 editor labels')
                    stats['sessions'] += 1
                    for index, event in enumerate(events):
                        stats[event['result']] += 1
                        if event['next']:
                            stats['transition_'+event['next'][0]] += 1
                        event.update(session=sid, repo=rec['repo'], split=rec['split'], index=index)
                        dest.write(json.dumps(event, separators=(',',':'))+'\n')
            part.unlink()
        if next(expected, None) is not None or not stats['sessions']:
            raise ValueError('Incomplete source')
    report = dict(provenance=info, counts=stats, events=fingerprint(target))
    (out/'report.json').write_text(json.dumps(report, sort_keys=True, indent=2)+'\n')
    return report


def checked(root):
    dest = root/'repair'
    report = json.loads((dest/'report.json').read_text())
    if report['provenance'] != source_info(root) or report['events'] != fingerprint(dest/'events.jsonl'):
        raise ValueError('Stale repair events')
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('root', type=Path)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--replay', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    if args.check or args.replay:
        result = checked(args.root)
    if not args.check or args.replay:
        with tempfile.TemporaryDirectory(dir=args.root) as temp:
            stage = Path(temp)/'repair'
            stage.mkdir()
            fresh = generate(args.root, stage, source_info(args.root))
            if args.replay:
                if fresh != result:
                    raise ValueError('Replay mismatch')
            else:
                stage.rename(args.root/'repair')
                result = fresh
    print(result['counts'])
