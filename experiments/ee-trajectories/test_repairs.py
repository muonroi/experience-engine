import json
import unittest

from repair_events import change, extract


def pair(key, outcome, old='one', new='two', path='demo'):
    kind = 'view' if outcome=='view' else 'str_replace'
    args = dict(path=path, command=kind, old_str=old, new_str=new)
    results = {
        'edited': "The file demo has been edited. Here's the result of running cat",
        'missing': 'ERROR:\nNo replacement was performed, old_str one',
        'multiple': 'ERROR:\nNo replacement was performed. Multiple occurrences of old_str',
        'view': "Here's the result of running "+chr(96)+"cat -n"+chr(96)+" on demo\n 1\tone\n 2\tone",
        'unknown': 'no result',
    }
    fn = dict(name='str_replace_editor', arguments=json.dumps(args))
    return [dict(role='assistant',tool_calls=[dict(id=key,function=fn)]),
            dict(role='tool',tool_call_id=key,name=fn['name'],content=results[outcome])]


class RepairTests(unittest.TestCase):
    def test_transformation(self):
        self.assertEqual(change(('a','b'), ('xay','xby')),'extend')
        self.assertEqual(change(('xay','xby'), ('a','b')),'trim')
        self.assertEqual(change(('x  a','b'), ('x a','b')),'spacing')
        for after in [('xay','xy'),('aa','ba'),('a','c'),('',None)]:
            self.assertEqual(change(('a','b'),after),'other')

    def test_repair_and_pre_action_evidence_are_separate(self):
        before = pair('1','view')+pair('2','multiple')
        rows = extract(before+pair('3','view')+pair('4','edited','a one','a two'))
        self.assertEqual(rows[0]['context'],'ambiguous')
        self.assertEqual(rows[0]['next'],['extend','edited',True])
        self.assertIsNone(rows[0]['prior'])
        self.assertNotIn('one',json.dumps(rows))
        changed = extract(before+pair('4','missing'))
        self.assertEqual(changed[1]['context'],'retry')
        self.assertEqual(changed[1]['prior'],'multiple')
        self.assertEqual(changed[0]['next'],['unchanged','missing',False])

    def test_break_on_any_untrusted_interruption(self):
        for middle in ([dict(role='user')],pair('u','unknown'),pair('v','view',path='else'),
                       pair('v','view')+pair('w','view'),[dict(role='tool',tool_call_id='orphan')]):
            data = extract(pair('a','missing')+middle+pair('b','edited'))
            self.assertIsNone(data[0]['next'])
        self.assertIsNone(extract(pair('a','multiple')+pair('b','edited',path='else'))[0]['next'])

    def test_no_ambiguous_or_invalid_pair(self):
        for key in ['name','tool_call_id']:
            p = pair('p','missing')
            p[-1][key] = 'bad'
            self.assertFalse(extract(p))
        self.assertFalse(extract(pair('a','multiple')*2))
        p = pair('a','edited')
        p[-1]['content'] = 'ERROR:'+p[-1]['content']
        self.assertFalse(extract(p))


if __name__ == '__main__':
    unittest.main()
