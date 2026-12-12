import unittest

import torch
import torch.nn.functional as F

from rank import ABSTAIN, K, MISS, Rank, build, decisions, fit, measure, threshold


def fixture():
    chunks = [{'id':str(i),'file':str(i),'text':'topic '+str(i),
               'split':'train' if i<18 else 'test'} for i in range(20)]
    rows = [{'id':str(i),'target':target,'question':'lookup',
             'kind':'heading' if target else 'synthetic_absent',
             'split':split} for i,(target,split) in enumerate([
                 ('0','train'),('1','train'),(None,'train'),('18','test')])]
    v = torch.eye(20)
    # The highest-scoring test chunk must never be a train distractor.
    queries = torch.stack([-v[0]+v[18],v[1],v[0],v[18]])
    return {'chunks':chunks,'queries':rows},v,queries


class Tests(unittest.TestCase):
    def setUp(self):
        torch.set_num_threads(1)
        torch.manual_seed(3)

    def test_pool_missing_is_not_negative(self):
        x,y,idx = build(*fixture())
        self.assertEqual(y.tolist(), [MISS,0,ABSTAIN,0])
        self.assertTrue((idx[:3] < 18).all())
        self.assertEqual(int(idx[-1,0]),18)
        self.assertTrue(torch.equal(x[2][:,:,0],(fixture()[2] @ fixture()[1].T).gather(1,idx)))

    def test_bad_reference(self):
        for ref in ('18','deleted',None):
            data,docs,queries = fixture()
            data['queries'][0]['target']=ref
            with self.assertRaises(ValueError):
                build(data,docs,queries)

    def test_qkv_receives_gradients(self):
        x,y,_ = build(*fixture())
        model = Rank(True)
        logits = model(*x)
        F.cross_entropy(logits,y,ignore_index=MISS).backward()
        for layer in (model.wq,model.wk,model.wv,model.no_hint):
            self.assertGreater(float(layer.weight.grad.abs().sum()),0)
        # Candidate permutation cannot change the null logit or candidate identity.
        q,d,f=x
        order=torch.randperm(K)
        alt = model(q,d[:,order],f[:,order])
        torch.testing.assert_close(alt[:,-1],logits[:,-1])
        torch.testing.assert_close(alt[:,:K],logits[:,order])

    def test_threshold_and_miss_denominator(self):
        logits=torch.zeros(4,K+1)
        logits[:,0]=torch.tensor([.9,.2,.4,.3])
        y=torch.tensor([0,0,ABSTAIN,MISS])
        cutoff=threshold(logits,y)
        result=measure(logits,y,cutoff)
        self.assertEqual(result,dict(n=4,positive=3,negative=1,missed=1,
                                     top1=2,top5=2,shown=1,correct=1,false_alerts=0))
        with self.assertRaises(ValueError):
            threshold(logits[:2],y[:2])
        logits[0,0]=torch.nan
        with self.assertRaises(ValueError):
            decisions(logits)

    def test_label_isolation(self):
        x,y,_ = build(*fixture())
        a=torch.tensor([True,True,False,False])
        b=torch.tensor([False,False,True,False])
        model,epoch = fit(x,y,a,b,True)
        y[3] = ABSTAIN
        alt,other = fit(x,y,a,b,True)
        self.assertEqual(epoch,other)
        torch.testing.assert_close(model(*x),alt(*x),rtol=0,atol=0)
        with self.assertRaises(ValueError):
            fit(x,y,a,a,False)


if __name__ == '__main__':
    unittest.main()
