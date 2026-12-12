import json
import unittest
from collections import Counter
from learn import extract, report, train, view, feature, split_for, SPLITS

OK="OBSERVATION:\nThe file sample has been edited. Here's the result of running cat"
BAD="OBSERVATION:\nNo replacement was performed, old_str example"
SEEN="OBSERVATION:\nHere's the result of running `cat -n` on sample\r\n  1\tone\r\n  2\tone\r\n  3"


def pair(key,cmd,text,old='one'):
    args={'command':cmd,'path':'sample','old_str':old}
    fn={'name':'str_replace_editor','arguments':json.dumps(args)}
    return [{'role':'assistant','tool_calls':[{'id':key,'function':fn}]},
            {'role':'tool','tool_call_ids':[key],'content':[{'text':text}]}]


class TransferTests(unittest.TestCase):
    def test_prefix_only_and_file_state(self):
        for output,label in ((OK,'edited'),(BAD,'missing')):
            rows=list(extract(pair('v','view',SEEN)+pair('e','str_replace',output),Counter()))
            self.assertEqual(rows[0][1:],('ambiguous',label))
        history=pair('v','view',SEEN)+[{'role':'user'}]+pair('e','str_replace',OK)
        self.assertEqual(list(extract(history,Counter()))[0][1],'unseen')

    def test_missing_view_and_partial(self):
        self.assertEqual(feature(view(SEEN,True),'zero',False),'partial')
        self.assertEqual(feature(view(SEEN,False),'zero',False),'absent')
        self.assertIsNone(view(SEEN.replace('2\t','4\t'),False))
        self.assertIsNone(view(SEEN+'\ntruncated',False))

    def test_pairing(self):
        for rows in (pair('x','str_replace','unknown'),pair('x','str_replace',BAD)*2,
                     pair('x','str_replace',OK)[:1]+pair('y','str_replace',BAD)[1:]):
            self.assertEqual(list(extract(rows,Counter())),[])

    def test_retry_is_distinct_but_repeats_do_not_vote_twice(self):
        rows=list(extract(sum([pair(k,'str_replace',BAD) for k in 'abc'],[]),Counter()))
        events={s:[('project',*r) for r in rows] for s in SPLITS}
        stats=report(events,{})['splits']
        self.assertEqual(stats['seed']['cases'],2)
        self.assertEqual(stats['seed']['retry_only']['tp'],1)
        self.assertEqual(stats['new_task']['cases'],0)
        self.assertEqual(stats['new_repo']['cases'],0)

    def test_no_holdout_training_or_easy_pass(self):
        events={s:[] for s in SPLITS}
        events['new_repo']=[('r',str(i),'absent','missing') for i in range(25)]
        self.assertEqual(train(events['new_repo']),['absent'])
        self.assertFalse(report(events,{})['passed_both'])
        self.assertEqual(report(events,{})['rules'],{})
        for i in range(50):
            if split_for(str(i),'x')=='new_repo':
                self.assertEqual(split_for(str(i),'y'),'new_repo')


if __name__=='__main__':
    unittest.main()
