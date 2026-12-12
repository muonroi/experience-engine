"""Local fixed-corpus retrieval pilot. No network or feedback writes."""
import copy
import hashlib
import json
import math
import os
import re
import sys
from pathlib import Path

import torch
from torch import nn
from torch.nn import functional as F

from encode import load

K = 16
SEED = 127
DIM = 24
FEATURES = 6
MISS = -1
ABSTAIN = K


def words(text):
    return set(re.findall(r'[\w]{3,}', text.casefold()))


def build(data, docs, queries):
    rows, chunks = data['queries'], data['chunks']
    lookup = {c['id']: i for i,c in enumerate(chunks)}
    if len(lookup) != len(chunks) or len(rows) != len({r['id'] for r in rows}):
        raise ValueError('Duplicate reference')
    for row in rows:
        ref = row['target']
        if (ref is None) != (row['kind']=='synthetic_absent'):
            raise ValueError('Invalid abstention')
        if ref is not None and (ref not in lookup or chunks[lookup[ref]]['split'] != row['split']):
            raise ValueError('Unknown reference or cross-split label')
    # Exclude future documents even as distractors during fitting.
    order = {'train':0, 'validation':1, 'test':2}
    levels = torch.tensor([order[c['split']] for c in chunks])
    limits = torch.tensor([order[r['split']] for r in rows])
    sim = queries @ docs.T
    sim.masked_fill_(levels[None,:] > limits[:,None], -torch.inf)
    cosine, idx = sim.topk(K,dim=1)
    if not cosine.isfinite().all():
        raise ValueError('Each candidate set needs 16 eligible chunks')
    target, lexical = [], []
    bag = [words(c['text']) for c in chunks]
    names = [words(c['file'].replace('-', ' ')) for c in chunks]
    for row, indices in zip(rows,idx.tolist(),strict=True):
        ref = row['target']
        if ref is None:
            target.append(ABSTAIN)
        else:
            t = lookup[ref]
            target.append(indices.index(t) if t in indices else MISS)
        w = words(row['question'])
        lexical.append([[
            len(bag[j] & w)/max(1,len(w)),
            len(names[j] & w)/max(1,len(w)),
            min(1.,len(chunks[j]['text'])/800)
        ] for j in indices])
    nearest = docs[idx]
    agreement = ((nearest @ nearest.transpose(1,2)).sum(-1)-1)/(K-1)
    feat = torch.cat([torch.stack([cosine,cosine-cosine[:,:1],agreement],dim=2),
                      torch.tensor(lexical)],dim=2)
    # A fixed random bottleneck limits learned parameters on a tiny training set.
    generator = torch.Generator().manual_seed(SEED)
    proj = torch.randn(docs.size(1),DIM,generator=generator)
    q = F.normalize(queries @ proj,dim=-1)
    d = F.normalize((docs @ proj)[idx],dim=-1)
    return (q,d,feat), torch.tensor(target), idx


class Rank(nn.Module):
    def __init__(self, attention):
        super().__init__()
        self.attention = attention
        self.base = nn.Linear(FEATURES,1)
        with torch.no_grad():
            self.base.weight.zero_()
            self.base.weight[0,0] = 12
            self.base.bias.fill_(-6)
        if attention:
            self.wq = nn.Linear(DIM,8)
            self.wk = nn.Linear(DIM+FEATURES,8)
            self.wv = nn.Linear(DIM+FEATURES,8)
            self.no_hint = nn.Linear(8,1)

    def forward(self,q,d,feat):
        scores = self.base(feat).squeeze(-1)
        null = torch.zeros_like(scores[:,:1])
        if self.attention:
            x = torch.cat([d,feat],dim=-1)
            key,value = self.wk(x),self.wv(x)
            affinity = (self.wq(q)[:,None,:]*key).sum(-1)/math.sqrt(key.size(-1))
            context = (affinity.softmax(-1).unsqueeze(-1)*value).sum(1)
            scores = scores+affinity+(value*context[:,None,:]).sum(-1)/math.sqrt(value.size(-1))
            null = self.no_hint(context)
        return torch.cat([scores,null],dim=-1)


def part(x,mask):
    return tuple(t[mask] for t in x)


def fit(x,y,train,val,attention):
    fit_mask = train & (y!=MISS)
    val_mask = val & (y!=MISS)
    if not fit_mask.any() or not val_mask.any() or (train & val).any():
        raise ValueError('Invalid training or validation mask')
    torch.manual_seed(SEED)
    model = Rank(attention)
    optimizer = torch.optim.AdamW(model.parameters(),lr=0.025,weight_decay=0.05)
    best = math.inf
    for epoch in range(1,101):
        optimizer.zero_grad()
        loss = F.cross_entropy(model(*part(x,fit_mask)),y[fit_mask])
        loss.backward()
        optimizer.step()
        with torch.no_grad():
            dev = F.cross_entropy(model(*part(x,val_mask)),y[val_mask]).item()
        if dev < best:
            best, saved, step = dev,copy.deepcopy(model.state_dict()),epoch
    model.load_state_dict(saved)
    return model.eval(),step


def decisions(logits):
    if not logits.isfinite().all():
        raise ValueError('Nonfinite prediction')
    score,ranking = logits[:,:K].sort(descending=True)
    return ranking,score[:,0]-logits[:,K]


def threshold(logits,y):
    # Maximize correct recommendations with <= 10% false alerts on
    # synthetic validation negatives. Break ties toward fewer interruptions.
    ranking,margin = decisions(logits)
    neg = y==ABSTAIN
    if not neg.any():
        raise ValueError('Missing validation negatives')
    grid = [float(margin.max())+1]+margin.unique().tolist()
    best = None
    for cutoff in grid:
        shown = margin>=cutoff
        if int((shown&neg).sum()) > .10*int(neg.sum()):
            continue
        key = (int((shown & (ranking[:,0]==y)).sum()),-int(shown.sum()),cutoff)
        if best is None or key>best:
            best = key
    return best[-1]


def measure(logits,y,cutoff):
    order,margin = decisions(logits)
    pos,neg = y!=ABSTAIN,y==ABSTAIN
    shown = margin>=cutoff
    hit = order[:,0]==y
    return dict(n=len(y),positive=int(pos.sum()),negative=int(neg.sum()),
                missed=int((y==MISS).sum()),top1=int(hit.sum()),
                top5=int((order[:,:5]==y[:,None]).any(1).sum()),
                shown=int(shown.sum()),correct=int((shown&hit).sum()),
                false_alerts=int((shown&neg).sum()))


def mask(rows,split,kind=None):
    return torch.tensor([r['split']==split and (not kind or r['kind']==kind) for r in rows])


def run(root,check):
    data,docs,queries = load(root)
    rows = data['queries']
    x,y,idx = build(data,docs,queries)
    train,val,test = (mask(rows,s) for s in ['train','validation','test'])
    source = hashlib.sha256(Path(__file__).read_bytes()+(root/'vectors.pt').read_bytes()).hexdigest()
    out = dict(source=source,revision=data['revision'],seed=SEED,train=int(train.sum()),
               training_misses=int((train & (y==MISS)).sum()),models={})
    review = [dict(id=r['id'],question=r['question'],
                   choices=[dict(file=data['chunks'][j]['file'],index=data['chunks'][j]['index'])
                            for j in sorted(ids)]) for r,ids in zip(rows,idx.tolist(),strict=True)
              if r['kind']=='manual']
    predictions = {}
    for name in ['cosine','linear','qkv']:
        epoch = 0
        if name=='cosine':
            logits = F.pad(x[2][:,:,0],(0,1))
        else:
            model,epoch = fit(x,y,train,val,name=='qkv')
            with torch.no_grad():
                logits = model(*x)
            if name=='qkv':
                path = root/'qkv.pt'
                if check:
                    snapshot = torch.load(path,map_location='cpu',weights_only=True)
                    if snapshot['source']!=source:
                        raise ValueError('Stale model')
                    model.load_state_dict(snapshot['weights'])
                    with torch.no_grad():
                        torch.testing.assert_close(model(*x),logits,rtol=0,atol=0)
                else:
                    torch.save(dict(source=source,weights=model.state_dict()),path)
        cutoff = threshold(logits[val],y[val])
        predictions[name] = decisions(logits)[0][:,0]
        result = dict(epoch=epoch,cutoff=cutoff)
        for label,subset in [('validation',val),('test',test),('manual',mask(rows,'test','manual')),
                             ('weak',mask(rows,'test','heading')),('absent',test & (y==ABSTAIN))]:
            result[label] = measure(logits[subset],y[subset],cutoff)
        out['models'][name]=result
    # Blind spot-check. Include anchors even on retrieval misses to check
    # the reference itself. No scores or system identity in this handoff.
    sheet = ['# Đối chiếu 24 câu hỏi Muonroi Docs', '',
             'Chọn đoạn trả lời được câu hỏi, có thể chọn nhiều đoạn. Ghi X nếu không đoạn nào đủ, ? nếu cần thêm thông tin. Danh sách gồm các đoạn tham chiếu và các lựa chọn đầu bảng đã trộn thứ tự. Một số câu chỉ có một lựa chọn.', '']
    by_id = {c['id']:c for c in data['chunks']}
    for i,row in enumerate(rows):
        if row['kind']!='manual':
            continue
        selected = {data['chunks'][idx[i,ranks[i]]]['id'] for ranks in predictions.values()}
        selected.add(row['target'])
        sheet.extend(['## '+row['question'], '', 'Mã '+row['id']+' · Chọn ____', ''])
        for j,ref in enumerate(sorted(selected,key=lambda r:hashlib.sha256((row['id']+r).encode()).digest())):
            chunk=by_id[ref]
            sheet.extend(['**'+chr(65+j)+'**  `docs/'+chunk['file']+'.md` · đoạn '+str(chunk['index']), '',
                          *['    '+line for line in chunk['text'].splitlines()], ''])
    review_file = root/'review.md'
    rendered = '\n'.join(sheet)
    if check:
        if review_file.read_text()!=rendered:
            raise ValueError('Stale review sheet')
    else:
        review_file.write_text(rendered)
    for name,obj in [('report',out),('review',review)]:

        path = root/(name+'.json')
        if check:
            if json.loads(path.read_text())!=obj:
                raise ValueError(name+' failed exact replication')
        else:
            path.write_text(json.dumps(obj,indent=2,ensure_ascii=False)+'\n')
    print(json.dumps(out,indent=2))


if __name__=='__main__':
    os.umask(0o077)
    torch.set_num_threads(1)
    run(Path(sys.argv[1]),'--check' in sys.argv)
