import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch
from collections import Counter

from normalize import build, identity, trace


def pair(key='a', name='execute_bash', command='npm test', response='[Command finished with exit code 1]'):
    args = dict(command=command, path='/private/file', old_str='private text')
    call = dict(id=key, function=dict(name=name, arguments=json.dumps(args)))
    return [dict(role='assistant', tool_calls=[call]),
            dict(role='tool', content=response, name=name, tool_call_id=key)]


class NormalizationTest(unittest.TestCase):
    def test_ambiguous_pairing_and_text_are_unknown(self):
        duplicate = pair()*2
        conflict = pair()
        conflict[1]['name'] = 'bash'
        parallel = pair()
        parallel[0]['tool_calls'].append(pair(key='b')[0]['tool_calls'][0])
        for msgs in (duplicate, conflict, parallel, pair()[:-1], pair(response='success'),
                     pair(response='[Command finished with exit code 1]\nmore'),
                     pair(response='[Command finished with exit code 999]'),
                     pair()+pair()[1:], pair()[:1]+pair('b')[1:]):
            steps, _ = trace('nebius', msgs, Counter())
            self.assertTrue(steps)
            self.assertTrue(all(step[-1] == 'unknown' for step in steps))

    def test_source_specific_contracts(self):
        msgs = pair() + pair('b', response='x\n[Command finished with exit code 0]\n')
        self.assertEqual(trace('nebius', msgs, Counter())[0], [['test',1,'nonzero'], ['test',1,'zero']])
        self.assertEqual(trace('nvidia', msgs, Counter())[0][0][-1], 'unknown')
        del msgs[1]['name']
        self.assertEqual(trace('orchard', msgs, Counter())[0][0][-1], 'nonzero')
        self.assertEqual(trace('nebius', msgs, Counter())[0][0][-1], 'unknown')
        self.assertEqual(trace('nebius', pair(command='npm test && other'), Counter())[0][0][0], 'shell')

    def test_no_raw_content_or_unrelated_result(self):
        msgs = pair(name='str_replace_editor', command='str_replace',
                    response='ERROR:\nNo replacement was performed, old_str private text')
        steps, edits = trace('nebius', msgs, Counter())
        self.assertEqual(edits[0][1:], ('unseen','missing'))
        self.assertNotIn('private', json.dumps([steps, edits]))
        msgs[1]['name'] = 'other'
        self.assertFalse(trace('nebius', msgs, Counter())[1])

    def test_repo_identity_and_unknown_grade(self):
        a = identity('nvidia', dict(repo='user/project',instance_id='u__p-1',trajectory_id='private',resolved=-1))
        b = identity('orchard', dict(metadata=json.dumps(dict(repo='User__Project',instance_id='U__P-1',
                     source='x', model='y', sample_idx=1, verify_status='unresolved'))))
        self.assertEqual(a['repo'], b['repo'])
        self.assertEqual(a['task'], b['task'])
        self.assertNotEqual(a['session'], b['session'])
        self.assertIsNone(a['resolved'])
        self.assertEqual(b['resolved'], 0)
        self.assertNotIn('private',json.dumps(a))

    def test_scale_swe_repository_has_unambiguous_owner(self):
        data = dict(repo='abc_xyz', instance_id='abc_xyz_pr24', model='m', source='scaleswe-M2.5',
                    sample_idx=0, verify_status='resolved')
        rec = identity('orchard', dict(metadata=json.dumps(data)))
        ref = identity('nebius', dict(repo='abc/xyz', instance_id='a', trajectory_id='b', resolved=0))
        self.assertEqual(rec['repo'], ref['repo'])
        for repo in ['abc_other','abc_x_yz']:
            with self.assertRaises(ValueError):
                identity('orchard', dict(metadata=json.dumps(dict(data,repo=repo))))

    def test_reduce_preserves_exit_and_task_labels_separately(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            def fake_parts(root, dest):
                for name in ('nebius','nvidia','orchard'):
                    part = out/(name+'.tmp')
                    items = [dict(session=name+str(i), repo='b'*64, task='t', resolved=i,
                                  steps=[], edits=[]) for i in (0,1)]
                    part.write_text(''.join(json.dumps(item)+'\n' for item in items))
                    counts = Counter(rows=2)
                    if name == 'nebius':
                        trace(name, pair(), counts)
                        trace(name, pair(name='str_replace_editor', command='str_replace',
                                         response="The file demo has been edited. Here's the result of running cat"), counts)
                    yield name,part,counts
            with patch('normalize.partitions',fake_parts):
                report = build(out,out)
            self.assertEqual(report['sources']['nebius']['exit_nonzero'],1)
            self.assertEqual(report['sources']['orchard']['split_overlap'],2)
            self.assertEqual(report['sources']['nvidia']['mixed_tasks'],1)
            self.assertEqual(report['external_repos'],0)


def audit(root):
    """Independently re-count outputs, enforce schema and resolve every contrast."""
    report = json.loads((root/'report.json').read_text())
    expected = {'nebius':67074, 'nvidia':18930, 'orchard':16924}
    sessions, partitions, external, overlap = {}, {}, set(), set()
    tasks = {}
    by_source, exits, splits, actions = Counter(), Counter(), Counter(), Counter()
    keys = {'source','repo','task','session','language','resolved','steps','edits','split'}
    digest = re.compile('[a-f0-9]{64}')
    with (root/'sessions.jsonl').open() as rows:
        for line in rows:
            r = json.loads(line)
            assert set(r) == keys and r['source'] in expected
            assert all(digest.fullmatch(r[k]) for k in ('repo','session','task'))
            assert r['language'] in {'js','ts','java','python','go','c','cpp','php','rust','unknown'}
            src, task, repo, sid = r['source'], r['task'], r['repo'], r['session']
            assert sid not in sessions and r['resolved'] in (0,1,None)
            sessions[sid] = (src,task,r['resolved'])
            by_source[src] += 1
            splits[src, r['split']] += 1
            if r['resolved'] is not None:
                tasks.setdefault((src, task),set()).add(r['resolved'])
            if src == 'orchard':
                assert r['split'] in ('external','overlap')
                (external if r['split']=='external' else overlap).add(repo)
            else:
                assert r['split'] in ('train','validation','test')
                assert partitions.setdefault(repo,r['split']) == r['split']
            for kind, ordinal, outcome in r['steps']:
                assert kind in {'test','build','shell','edit','read','write','other','finish'}
                assert type(ordinal) is int and 0 <= ordinal <= len(r['steps'])
                assert outcome in {'unknown','nonzero','zero'}
                if outcome != 'unknown':
                    assert src != 'nvidia' and kind in {'test','build','shell'}
                exits[src,outcome] += 1
                actions[src,kind] += 1
            for anchor,code,verdict in r['edits']:
                assert src == 'nebius' and digest.fullmatch(anchor)
                assert code in {'ambiguous','absent','unique','retry','unseen','partial'}
                assert verdict in {'edited','missing','multiple'}
    assert external.isdisjoint(partitions) and overlap <= partitions.keys()
    assert report['records'] == len(sessions)
    for src, count in expected.items():
        stats = report['sources'][src]
        assert by_source[src]+stats.get('duplicate',0) == count == stats['rows']
        for k in ('zero','nonzero','unknown'):
            assert exits[src,k] == stats.get('exit_'+k,0)
        for k in ('train','validation','test','overlap','external'):
            assert splits[src,k] == stats.get('split_'+k,0)
        for k in ('test','build','shell','edit','read','write','other','finish'):
            assert actions[src,k] == stats.get(k,0)
    mixed = {k for k, labels in tasks.items() if len(labels)==2}
    with (root/'contrasts.jsonl').open() as rows:
        for line in rows:
            pair = json.loads(line)
            assert set(pair) == {'source','task','resolved','unresolved'}
            key = pair['source'], pair['task']
            mixed.remove(key)
            assert sessions[pair['resolved']] == (*key,1)
            assert sessions[pair['unresolved']] == (*key,0)
    assert not mixed
    print('Verified', len(sessions), 'sessions and all contrast links and repository exclusions')


if __name__ == '__main__':
    if len(sys.argv)==2 and Path(sys.argv[1]).is_dir():
        audit(Path(sys.argv[1]))
    else:
        unittest.main()
