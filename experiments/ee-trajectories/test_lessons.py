import json
from pathlib import Path
import tempfile
import unittest

from lessons import aggregate, candidate, preview, select, shell_observations


def example(split, index, context='absent', outcome='missing', **changes):
    e = dict(anchor=split+str(index), repo=split+str(index%4), session=split+str(index),
             split=split,index=0,context=context,prior=None,result=outcome,next=None)
    e.update(changes)
    return e


class LessonTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)/'rows.jsonl'

    def write(self, rows):
        self.path.write_text(''.join(json.dumps(r)+'\n' for r in rows))

    def fixture(self, n=12, false_alerts=0):
        rows = []
        for split in ('train','validation','test'):
            for i in range(40 if split=='train' else n):
                if split=='test' and i < false_alerts:
                    rows.append(example(split,i,outcome='edited'))
                    continue
                rows.append(example(split,i,next=['spacing','edited',True]))
                rows.append(example(split,i,'unique','edited',
                                    anchor=split+str(i)))
                rows[-1]['index'] = 1
        self.write(rows)
        triggers, repairs, totals, _ = aggregate(self.path)
        selected = select(triggers,repairs)
        self.assertEqual(len(selected),1)
        return selected[0],candidate(selected[0],triggers,repairs,totals)

    def test_unseen_outcomes_do_not_change_training_selection(self):
        good,card = self.fixture()
        bad,blocked = self.fixture(false_alerts=2)
        self.assertEqual(good,bad)
        self.assertEqual(card['status'],'review_only')
        self.assertFalse(card['productionEligible'])
        self.assertEqual(blocked['status'],'needs_trigger_evidence')
        self.assertEqual(preview([card],'str_replace_editor','absent'),card['id'])
        self.assertIsNone(preview([blocked],'str_replace_editor','absent'))
        self.assertIsNone(preview([card],'Bash','absent'))
        self.assertIsNone(preview([card],'str_replace_editor','partial'))
        self.assertIsNone(preview([card],'str_replace_editor','retry'))
        self.assertIsNone(preview([card],'str_replace_editor','absent','missing'))

    def test_perfect_but_underpowered_is_not_verified(self):
        _,card = self.fixture(n=9)
        self.assertFalse(card['familyRepairVerified'])
        self.assertFalse(card['triggerVerified'])

    def test_leakage_rejected_or_excluded_even_when_test_first(self):
        self.write([example('test',0,anchor='shared'),example('train',0,anchor='shared'),
                    example('train',0,anchor='shared')])
        _,_,totals,excluded = aggregate(self.path)
        self.assertEqual(totals['test'].total(),0)
        self.assertEqual(excluded['earlier_fold'],1)
        self.assertEqual(excluded['duplicate_context'],1)
        self.write([example('test',0,repo='same'),example('train',1,repo='same')])
        with self.assertRaises(ValueError):
            aggregate(self.path)

    def test_invalid_or_cross_split_repair_cannot_vote(self):
        first = example('test',0,next=['trim','edited',False])
        second = example('test',1,'unique','edited',anchor='shared',session='test0')
        second['index'] = 1
        self.write([first, second, example('train',1,anchor='shared')])
        _,repairs,_,excluded = aggregate(self.path)
        self.assertEqual(excluded['earlier_fold_followup'],1)
        self.assertFalse(repairs)
        for rows in ([first], [first,example('test',1)], [first,dict(second,result='multiple')]):
            self.write(rows)
            with self.assertRaises(ValueError):
                aggregate(self.path)

    def test_shell_proxy_keeps_unknown_and_ignores_unpaired_sources(self):
        rec = dict(steps=[['shell',1,'nonzero'],['shell',1,'unknown'],['shell',1,'zero']],
                   source='nebius',split='train')
        self.write([rec,dict(rec, source='nvidia'),dict(rec,source='orchard',split='overlap')])
        self.assertEqual(shell_observations(self.path),{'train/immediate':{'unknown':1}})


if __name__ == '__main__':
    unittest.main()
