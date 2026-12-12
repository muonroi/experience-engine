"""Offline proxy only. A repeated shell exit is not a human usefulness label."""
import argparse
from collections import defaultdict
import hashlib
import json
import math
import os
from pathlib import Path
import tempfile

import torch
from torch import nn
from torch.nn import functional as F

WINDOW = 8
SEED = 127
TYPES = ('shell','test','build','read','edit','write','other','finish')
Q = len(TYPES) + 5
K = len(TYPES) + 6
D = 12
FEATURES = {name: [int(t == name) for t in TYPES] for name in TYPES}


def examples(steps):
    """Predict only repeats where the latest same invocation returned nonzero."""
    last = {}
    for pos, (kind, ident, outcome) in enumerate(steps):
        if not ident:
            continue
        previous = last.get(ident)
        last[ident] = (pos, outcome)
        if previous is None or previous[1] != 'nonzero' or outcome not in ('zero','nonzero'):
            continue
        recent = steps[max(0, pos-WINDOW):pos]
        gap = pos - previous[0]
        q = FEATURES[kind] + [1/gap, float(gap == 1), min(gap,32)/32,
                              sum(s[1] == ident for s in recent)/WINDOW,
                              sum(s[0] in ('edit','write') for s in recent[-gap+1:])/WINDOW if gap>1 else 0]
        kv = []
        for age, (action, key, result) in enumerate(reversed(recent), 1):
            kv.append(FEATURES[action] + [int(key == ident), 1/age, int(result == 'nonzero'),
                                         int(result == 'zero'), int(result == 'unknown'), 1])
        kv.extend([[0]*K]*(WINDOW-len(kv)))
        yield q, kv, int(outcome == 'nonzero')


def tensors(rows):
    q, kv, y = zip(*rows)
    return tuple(torch.tensor(x, dtype=torch.float32) for x in (q, kv, y))


def dataset(path):
    data = defaultdict(list)
    projects = defaultdict(set)
    h = hashlib.sha256()
    with path.open('rb') as f:
        for line in f:
            h.update(line)
            rec = json.loads(line)
            split = rec['split']
            if rec['source'] == 'orchard' and split == 'overlap':
                continue
            if rec['source'] == 'nvidia':
                continue  # no verifiable per-call results
            if (rec['source'], split) not in {('nebius','train'),('nebius','validation'),
                                               ('nebius','test'),('orchard','external')}:
                raise ValueError('Unexpected partition')
            for example in examples(rec['steps']):
                projects[split].add(rec['repo'])
                data[split].append(example)
    if any(projects[a] & projects[b] for a in projects for b in projects if a != b):
        raise ValueError('Repository leakage')
    if not all(data.get(s) for s in ('train','validation','test')):
        raise ValueError('Missing training or held-out labels')
    return {k:tensors(v) for k,v in data.items()}, {k:len(v) for k,v in projects.items()}, h.hexdigest()


class Retry(nn.Module):
    def __init__(self, mode):
        super().__init__()
        self.mode = mode
        if mode == 'linear':
            self.head = nn.Linear(Q+K*WINDOW, 1)
        else:
            self.q = nn.Linear(Q,D)
            self.k = nn.Linear(K,D)
            if mode == 'qkv':
                self.v = nn.Linear(K,D)
            self.head = nn.Linear(Q + (D if mode == 'qkv' else 1),1)

    def forward(self, x, history):
        if self.mode == 'linear':
            summary = history.flatten(1)
        else:
            score = (self.q(x).unsqueeze(1) * self.k(history)).sum(-1) / math.sqrt(D)
            alpha = score.masked_fill(history[:, :, -1] == 0, -torch.inf).softmax(-1)
            # The QK ablation can retrieve the previous exit bit only.
            v = self.v(history) if self.mode == 'qkv' else history[:, :, -4:-3]
            summary = (alpha.unsqueeze(-1) * v).sum(1)
        return self.head(torch.cat([x,summary],1)).squeeze(-1)


def fit(mode, training):
    torch.manual_seed(SEED)
    model = Retry(mode)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.008)
    q,h,y = training
    for _ in range(8):
        for ids in torch.randperm(len(y)).split(512):
            optimizer.zero_grad()
            loss = F.binary_cross_entropy_with_logits(model(q[ids],h[ids]),y[ids])
            loss.backward()
            optimizer.step()
    return model.eval()


def score(name, model, q, h):
    if name == 'immediate':
        return q[:,len(TYPES)+1]
    if name == 'cosine':
        # Fixed query asks for a recent matching action with the same ordinal.
        query = torch.cat([q[:,:len(TYPES)], torch.ones(len(q),2)],1)
        sim = F.cosine_similarity(query.unsqueeze(1), h[:,:,:len(TYPES)+2], dim=-1)
        weights = (sim*5).masked_fill(h[:,:,-1] == 0, -torch.inf).softmax(-1)
        return (weights*h[:,:,-4]).sum(-1)
    return model(q,h).sigmoid()


def threshold(scores, y):
    # Never split a tie to satisfy a gate. Among eligible thresholds maximize recall.
    values, order = scores.sort(descending=True)
    tp = y[order].cumsum(0)
    n = torch.arange(1,len(y)+1)
    end = torch.cat([values[:-1] != values[1:],torch.tensor([True])])
    good = end & (n>=10) & (tp*10 >= n*9) & ((n-tp)*100 <= (y==0).sum())
    if not good.any() or not (y==0).any():
        return None
    return float(values[good][-1])


def metrics(y, selected):
    alerts = int(selected.sum())
    tp = int(y[selected].sum())
    pos = int(y.sum())
    def rate(x,n):
        return round(x/n,6) if n else None
    return dict(alerts=alerts, true=tp, false=alerts-tp, precision=rate(tp,alerts),
                recall=rate(tp,pos), fpr=rate(alerts-tp,len(y)-pos))


def evaluate(scores, y, cutoff):
    if not torch.isfinite(scores).all():
        raise ValueError('Invalid score')
    chosen = scores>=cutoff if cutoff is not None else torch.zeros_like(y,dtype=torch.bool)
    top = torch.zeros_like(y,dtype=torch.bool)
    # Fixed random permutation breaks ties independently of outcomes and chronology.
    perm = torch.randperm(len(y), generator=torch.Generator().manual_seed(SEED))
    ids = perm[scores[perm].argsort(descending=True, stable=True)[:len(y)//100]]
    top[ids] = True
    return dict(policy=metrics(y,chosen), top_one_percent=metrics(y,top))


def run(root):
    torch.set_num_threads(1)
    torch.use_deterministic_algorithms(True)
    data, projects, provenance = dataset(root/'sessions.jsonl')
    if json.loads((root/'report.json').read_text())['provenance']['sessions.jsonl'] != provenance:
        raise ValueError('Unverified session index')
    result = dict(seed=SEED, sessions_sha256=provenance, production_eligible=False,
                  target='nonzero_exit_on_repeat', splits={}, models={})
    for split, (_,_,y) in data.items():
        result['splits'][split] = dict(cases=len(y), positives=int(y.sum()), repos=projects[split])
    for name in ('immediate','cosine','linear','qk','qkv'):
        model = None if name in ('immediate','cosine') else fit(name,data['train'])
        with torch.no_grad():
            scores = {s:score(name,model,q,h) for s,(q,h,_) in data.items() if s!='train'}
            cutoff = threshold(scores['validation'],data['validation'][2])
            item = dict(threshold=cutoff)
            for s,pred in scores.items():
                item[s] = evaluate(pred, data[s][2], cutoff)
            if model is not None:
                item['weights'] = {k:v.tolist() for k,v in model.state_dict().items()}
            result['models'][name] = item
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('root',type=Path)
    parser.add_argument('--check',action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    report = run(args.root)
    dest = args.root/'retry.json'
    if args.check:
        if json.loads(dest.read_text()) != report:
            raise ValueError('Model or metrics did not reproduce')
    else:
        with tempfile.TemporaryDirectory(dir=args.root) as tmp:
            scratch = Path(tmp)/'output'
            scratch.write_text(json.dumps(report,sort_keys=True)+'\n')
            scratch.replace(dest)
    print(report['splits'])
    for name, rec in report['models'].items():
        print(name,rec['threshold'],rec['test'])
