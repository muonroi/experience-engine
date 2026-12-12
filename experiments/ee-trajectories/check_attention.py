import unittest

import torch

from retry_attention import examples, tensors, Retry, threshold, evaluate, WINDOW


class PrefixTests(unittest.TestCase):
    def test_current_and_later_answers_do_not_enter_input(self):
        prefix = [('shell',1,'nonzero'), ('edit',0,'unknown')]
        a = list(examples(prefix+[('shell',1,'zero')]))
        b = list(examples(prefix+[('shell',1,'nonzero'), ('shell',2,'zero')]))
        self.assertEqual(a[0][:2],b[0][:2])
        self.assertNotEqual(a[0][-1],b[0][-1])
        self.assertEqual(len(a[0][1]),WINDOW)
        self.assertEqual(a[0][1][1][-4],1)
        self.assertEqual(a[0][1][0][-4],0)

    def test_repeat_and_unknown_boundaries(self):
        for outcomes in [('zero','nonzero'), ('unknown','zero'), ('nonzero','unknown','nonzero')]:
            self.assertFalse(list(examples([('shell',1,o) for o in outcomes])))
        self.assertFalse(list(examples([('shell',1,'nonzero'),('shell',2,'zero')])))

    def test_both_projections_and_values_receive_gradients(self):
        model = Retry('qkv')
        x,h,_ = tensors(list(examples([('shell',1,'nonzero'),('edit',0,'unknown'),('shell',1,'zero')])))
        model(x,h).sum().backward()
        for layer in (model.q,model.k,model.v):
            self.assertGreater(layer.weight.grad.abs().sum().item(),0)

    def test_tied_scores_cannot_pass_by_truncation(self):
        y = torch.tensor([1.]*10+[0.]*100)
        self.assertIsNone(threshold(torch.ones_like(y),y))
        self.assertEqual(threshold(y,y),1.)
        self.assertEqual(evaluate(y,y,None)['policy']['alerts'],0)
        self.assertEqual(evaluate(y,y,1.)['top_one_percent']['alerts'],1)


if __name__ == '__main__':
    unittest.main()
