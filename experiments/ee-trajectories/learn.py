"""Offline editor failure study. No execution, model calls, or production feedback."""
import hashlib
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

import pyarrow.parquet as pq

SPLITS = ('seed', 'new_task', 'new_repo')
RULES = {
    'retry': 'Re-read the file before retrying a rejected replacement with the same anchor.',
    'ambiguous': 'Include enough surrounding lines to identify one occurrence.',
    'absent': 'Refresh the source and copy the exact current text before replacing it.',
    'unseen': 'Inspect the target before choosing a replacement.',
    'partial': 'Read the missing portion of the target before replacing it.',
    'unique': 'Recheck even a unique visible anchor before editing.',
}


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def split_for(repo, task):
    if int(digest('repo:'+repo)[:8], 16) % 5 == 0:
        return 'new_repo'
    return 'new_task' if int(digest('task:'+task)[:8], 16) % 5 == 0 else 'seed'


def label(observation):
    if observation.startswith('OBSERVATION:\nNo replacement was performed, old_str '):
        return 'missing'
    if observation.startswith('OBSERVATION:\nNo replacement was performed. Multiple occurrences of old'):
        return 'multiple'
    if re.match(r"^OBSERVATION:\nThe file [^\r\n]+ has been edited\. Here's the result of running",observation):
        return 'edited'
    return None


def view(observation, ranged):
    lines = observation.splitlines()
    if len(lines)<3 or lines[0]!='OBSERVATION:' or not lines[1].startswith("Here's the result of running `cat -n` on "):
        return None
    chunks = []
    last = None
    for i,line in enumerate(lines[2:],start=2):
        # Some exports trim the tab on a final empty numbered line.
        if i==len(lines)-1 and re.fullmatch(r' *\d{1,10}',line):
            line+='\t'
        m = re.fullmatch(r' *(\d{1,10})\t(.*)',line)
        if not m or (last is not None and int(m[1])!=last+1):
            return None
        last = int(m[1])
        chunks.append(m[2])
    return '\n'.join(chunks), not ranged and last==len(chunks)


def feature(snapshot, old, retry):
    if retry:
        return 'retry'
    if not snapshot:
        return 'unseen'
    text, full = snapshot
    n = text.count(old)
    if n > 1:
        return 'ambiguous'
    if n == 1:
        return 'unique'
    return 'absent' if full else 'partial'


def parse_action(msg):
    calls = msg.get('tool_calls')
    if msg.get('role')!='assistant' or not isinstance(calls,list) or len(calls)!=1:
        return None
    call = calls[0]
    if not isinstance(call,dict) or not isinstance(call.get('id'),str) or not call['id']:
        return None
    fn = call.get('function')
    if not isinstance(fn,dict) or fn.get('name')!='str_replace_editor':
        return None
    args = fn.get('arguments')
    if isinstance(args,str):
        try:
            args=json.loads(args)
        except ValueError:
            return None
    if not isinstance(args,dict) or not isinstance(args.get('path'),str) or not args['path']:
        return None
    return call['id'], args


def result_text(msg):
    c = msg.get('content')
    if isinstance(c,str):
        return c
    if isinstance(c,list) and len(c)==1 and isinstance(c[0],dict) and isinstance(c[0].get('text'),str):
        return c[0]['text']
    return ''


def extract(messages, stats):
    # Count ambiguous IDs only for data validation, never as a predictive feature.
    called,returned=Counter(),Counter()
    for msg in messages:
        for c in msg.get('tool_calls') or []:
            if isinstance(c,dict) and isinstance(c.get('id'),str):
                called[c['id']]+=1
        if msg.get('role')=='tool':
            returned.update(k for k in msg.get('tool_call_ids') or [] if isinstance(k,str))
    views,failed={},{}
    for i,msg in enumerate(messages):
        if msg.get('role')=='tool':
            continue
        action=parse_action(msg)
        if not action:
            # Shell calls, parallel tool calls, unstructured turns and human
            # intervention could have modified a file. Invalidate all evidence.
            views.clear()
            failed.clear()
            continue
        key,args=action
        path,kind=args['path'],args.get('command')
        result=messages[i+1] if i+1<len(messages) else {}
        if (called[key]!=1 or returned[key]!=1 or result.get('role')!='tool'
                or result.get('tool_call_ids')!=[key]):
            stats['unpaired_editor']+=1
            views.clear()
            failed.clear()
            continue
        if kind=='view':
            views[path]=view(result_text(result),args.get('view_range') is not None)
            failed.pop(path,None)
            continue
        old=args.get('old_str')
        if kind!='str_replace' or not isinstance(old,str) or not old:
            views.clear()
            failed.clear()
            continue
        stats['attempts']+=1
        code=feature(views.get(path),old,failed.get(path)==old)
        outcome=label(result_text(result))
        if outcome is None:
            stats['unknown']+=1
            views.clear()
            failed.clear()
            continue
        stats[outcome]+=1
        yield digest(' '.join(old.split())),code,outcome
        if outcome=='edited':
            views.clear()
            failed.clear()
        else:
            failed[path]=old


def lower_bound(positive,n):
    if not n:
        return 0.
    z=1.96
    p=positive/n
    return (p+z*z/(2*n)-z*math.sqrt((p*(1-p)+z*z/(4*n))/n))/(1+z*z/n)


def summarize(events):
    counts=defaultdict(Counter)
    for _,_,code,outcome in events:
        counts[code][outcome]+=1
    return {k:dict(counts[k]) for k in sorted(counts)}


def train(seed):
    selected=[]
    for code,c in summarize(seed).items():
        n=sum(c.values())
        if n>=20 and lower_bound(n-c.get('edited',0),n)>=.80:
            selected.append(code)
    return selected


def evaluate(events, rules):
    tp=fp=fn=tn=0
    projects=set()
    for repo,_,code,outcome in events:
        bad=outcome!='edited'
        if code in rules:
            projects.add(repo)
            tp+=bad
            fp+=not bad
        else:
            fn+=bad
            tn+=not bad
    ratio=lambda x,n: round(x/n,6) if n else None
    return dict(tp=tp,fp=fp,fn=fn,tn=tn,notified_projects=len(projects),
                precision=ratio(tp,tp+fp),recall=ratio(tp,tp+fn),fpr=ratio(fp,fp+tn),
                passes=bool(tp+fp>=10 and tn+fp and tp*10>=9*(tp+fp) and fp*100<=tn+fp))


def report(events, stats):
    # No repeated normalized anchor across splits or duplicated votes per anchor.
    seen=set()
    groups={}
    for name in SPLITS:
        unique=[]
        votes=set()
        for event in events[name]:
            # Keep first observation of each context per normalized anchor.
            # In particular, a later retry is distinct from the initial edit.
            key=(event[1],event[2])
            if event[1] in seen or key in votes:
                continue
            votes.add(key)
            unique.append(event)
        seen.update(e[1] for e in unique)
        groups[name]=unique
    rules=train(groups['seed'])
    result={'counts':dict(stats),'rules':{k:RULES[k] for k in rules},'splits':{}}
    for name,group in groups.items():
        result['splits'][name]=dict(
            raw=len(events[name]),cases=len(group),anchors=len({e[1] for e in group}),projects=len({e[0] for e in group}),
            frequencies=summarize(group),learned=evaluate(group,rules),
            retry_only=evaluate(group,['retry']))
    result['candidate_only']=True
    result['passed_both']=all(result['splits'][s]['learned']['passes'] for s in SPLITS[1:])
    return result


def study(root):
    stats=Counter()
    events=defaultdict(list)
    sessions=set()
    for line in Path(__file__).with_name('tool.sha256').read_text().splitlines():
        checksum,name=line.split()
        with (root/name).open('rb') as f:
            if hashlib.file_digest(f,'sha256').hexdigest()!=checksum:
                raise ValueError('Unexpected shard')
            f.seek(0)
            reader=pq.ParquetFile(f)
            for batch in reader.iter_batches(batch_size=48,columns=['instance_id','traj_id','messages'],use_threads=False):
                for row in batch.to_pylist():
                    stats['rows']+=1
                    instance=row['instance_id']
                    sid=row['traj_id']
                    if not instance or not sid:
                        stats['missing_id']+=1
                        continue
                    if sid in sessions:
                        stats['duplicate_session']+=1
                        continue
                    sessions.add(sid)
                    # SWE-smith instance names begin owner__repo.<commit>.<mutation>.
                    m=re.match(r'^(.+?__.+?)\.[0-9a-fA-F]{7,40}\.',instance)
                    if not m:
                        stats['unknown_repo']+=1
                        continue
                    repo=m[1].lower()
                    split=split_for(repo,instance)
                    try:
                        messages=json.loads(row['messages'])
                    except (ValueError,TypeError):
                        stats['malformed']+=1
                        continue
                    if not isinstance(messages,list) or not all(isinstance(a,dict) for a in messages):
                        stats['malformed']+=1
                        continue
                    if not any(a.get('tool_calls') for a in messages):
                        stats['unstructured']+=1
                        continue
                    stats['structured']+=1
                    before=len(events[split])
                    for anchor,code,outcome in extract(messages,stats):
                        events[split].append((repo,anchor,code,outcome))
                    if len(events[split])>before:
                        stats['labeled_sessions']+=1
    if stats['rows']!=24100 or not events['seed']:
        raise ValueError('Unexpected dataset coverage: '+str(stats))
    return report(events,stats)


if __name__=='__main__':
    os.umask(0o077)
    root=Path(sys.argv[1])
    result=study(root)
    output=root/'report.json'
    if '--check' in sys.argv:
        if json.loads(output.read_text())!=result:
            raise ValueError('Reproduction failed')
    else:
        output.write_text(json.dumps(result,indent=2,sort_keys=True)+'\n')
    print(result['counts'])
    print(result['rules'])
    for key,v in result['splits'].items():
        print(key,v['anchors'],v['projects'],v['learned'])
