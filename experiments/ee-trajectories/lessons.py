"""Mine and validate offline lesson proposals from de-identified event sequences."""
import argparse
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import tempfile

import learn
from repair_events import checked, fingerprint
from sources import SOURCES

SPLITS = ('train', 'validation', 'test')
FAILURES = ('missing', 'multiple')
TRIGGERS = {
    'absent': 'The complete current file view contains no exact match for the replacement target.',
    'ambiguous': 'The current view contains more than one exact match for the replacement target.',
    'retry_missing': 'The same target in this file was just rejected as missing and has not been refreshed.',
    'retry_multiple': 'The same target in this file was just rejected as ambiguous and has not been refreshed.',
}
ACTIONS = {
    'spacing': 'Compare whitespace with the current source. Copy the exact target only if the intended edit still applies.',
    'extend': 'Include unchanged surrounding lines on both sides of the substitution to identify the intended occurrence.',
    'trim': 'Remove stale surrounding text from both sides while preserving the intended change.',
}
FALLBACK = {
    'missing': 'Re-read the file and locate the exact current target before attempting the substitution.',
    'multiple': 'Check the complete file and identify a unique target before attempting the substitution.',
}


def condition(code, prior):
    if code == 'retry':
        if prior not in FAILURES:
            raise ValueError('Retry without an observed prior failure')
        return 'retry_'+prior
    if code not in learn.RULES or prior is not None:
        raise ValueError('Unknown editor state')
    return code


def records(path):
    """Attach follow-up evidence only to the repair evaluation, never to the key."""
    pending = None
    with path.open() as rows:
        for line in rows:
            row = json.loads(line)
            if pending is not None:
                linked = pending['next']
                if linked and (pending['session'] != row['session'] or row['index'] != pending['index']+1
                               or linked[1] != row['result'] or pending['split'] != row['split']):
                    raise ValueError('Broken transition')
                yield pending, row if linked else None
            pending = row
    if pending is not None:
        if pending['next']:
            raise ValueError('Truncated transition')
        yield pending, None


def partitions(path):
    # Reserve an anchor for its earliest fold, even if its first outcome is a
    # success. Exclude cross-fold reuse on either side of a transition.
    anchors, repos = {}, {}
    for row, _ in records(path):
        split = row['split']
        if repos.setdefault(row['repo'], split) != split:
            raise ValueError('Repository leakage')
        rank = SPLITS.index(split)
        anchor = row['anchor']
        anchors[anchor] = min(rank, anchors.get(anchor, rank))
    return anchors


def ratio(num, den):
    return round(num/den, 6) if den else None


class Votes:
    def __init__(self):
        self.labels = Counter()
        self.projects = set()
        self.examples = {}

    def add(self, event, outcome):
        self.labels[outcome] += 1
        self.projects.add(event['repo'])
        self.examples.setdefault(outcome, [event['session'], event['index']])

    def evidence(self, positive):
        n = self.labels.total()
        hits = self.labels[positive]
        return dict(count=n, correct=hits, repos=len(self.projects), outcomes=dict(self.labels),
                    rate=ratio(hits,n), lower95=round(learn.lower_bound(hits,n),6),
                    exampleRefs=self.examples)


def aggregate(path):
    owners = partitions(path)
    triggers, repairs = defaultdict(Votes), defaultdict(Votes)
    totals, excluded = defaultdict(Counter), Counter()
    seen = set()
    for e, after in records(path):
        split, anchor, y = e['split'], e['anchor'], e['result']
        if owners[anchor] != SPLITS.index(split):
            excluded['earlier_fold'] += 1
            continue
        name = condition(e['context'],e['prior'])
        key = (anchor,name)
        if key not in seen:
            seen.add(key)
            triggers[split,name].add(e,y)
            totals[split][y] += 1
        else:
            excluded['duplicate_context'] += 1
        if after is None:
            continue
        if owners[after['anchor']] != SPLITS.index(split):
            excluded['earlier_fold_followup'] += 1
            continue
        op,outcome,viewed = e['next']
        if y not in FAILURES or op not in (*ACTIONS, 'other','unchanged'):
            raise ValueError('Invalid transition')
        if op == 'other':
            excluded['unverified_change'] += 1
            continue
        # Local uniqueness can hold in a partial view. Never assume global uniqueness.
        stage = ('view_unique' if after['context']=='unique' else 'view_other') if viewed else 'direct'
        key = (anchor,y,op,stage)
        if key in seen:
            excluded['duplicate_transition'] += 1
            continue
        seen.add(key)
        repairs[split,y,op,stage].add(e,outcome)
    return triggers, repairs, totals, excluded


def qualifies(ev, *, train):
    return (ev['repos'] >= 3 and
            (ev['count'] >= 20 and ev['lower95'] >= .80 if train else
             ev['count'] >= 10 and ev['correct'] * 10 >= ev['count'] * 9))


def select(triggers, repairs):
    """All choices are made exclusively from training votes."""
    selected = []
    for name in sorted(TRIGGERS):
        counts = triggers['train',name].labels
        family = max(FAILURES, key=lambda f: counts[f])
        if not qualifies(triggers['train',name].evidence(family), train=True):
            continue
        options = []
        for op in ACTIONS:
            for stage in ('direct','view_unique'):
                evidence = repairs['train',family,op,stage].evidence('edited')
                if qualifies(evidence,train=True):
                    options.append((evidence['lower95'],evidence['count'],op,stage))
        selected.append((name,family,max(options)[2:] if options else None))
    return selected


def candidate(selection, triggers, repairs, totals):
    name, family, technique = selection
    trigger, remedy, controls = {}, {}, {}
    for split in SPLITS:
        ev = triggers[split,name].evidence(family)
        ev['controls'] = totals[split].total()-totals[split][family]
        ev['fpr'] = ratio(ev['count']-ev['correct'],ev['controls'])
        ev['recall'] = ratio(ev['correct'],totals[split][family])
        trigger[split] = ev
        if technique:
            op, stage = technique
            remedy[split] = repairs[split,family,op,stage].evidence('edited')
        controls[split] = {s:repairs[split,family,'unchanged',s].evidence('edited')
                           for s in ('direct','view_unique','view_other')}
    holds = SPLITS[1:]
    trigger_ok = all(qualifies(trigger[s],train=False) and trigger[s]['controls'] > 0 and
                     (trigger[s]['count']-trigger[s]['correct'])*100 <= trigger[s]['controls'] for s in holds)
    repair_ok = bool(technique) and all(qualifies(remedy[s],train=False) for s in holds)
    if technique:
        op,stage = technique
        solution = ('Read the current file and verify a single exact match. ' if stage=='view_unique' else '') + ACTIONS[op]
    else:
        solution = FALLBACK[family]
    status = 'needs_trigger_evidence' if not trigger_ok else (
        'review_only' if repair_ok else 'needs_repair_evidence')
    return dict(id='public-editor-v1-'+name, trigger=TRIGGERS[name],
                conditions=['str_replace_editor','str_replace',name],
                failureMode='replacement_target_'+family, solution=solution,
                judgment='Require a single exact match in the intended file before literal replacement.',
                evidenceClass='log', technique=list(technique) if technique else None,
                solutionOrigin='observed_family_pattern' if technique else 'unverified_review_template',
                triggerVerified=trigger_ok, familyRepairVerified=repair_ok,
                triggerEvidence=trigger, familyRepairEvidence=remedy, unchangedComparison=controls,
                status=status, productionEligible=False)


def preview(cards, tool, context, prior=None):
    """Return an offline review ID only. A missing or unproven proposal abstains."""
    if tool != 'str_replace_editor' or context not in learn.RULES:
        return None
    if (context == 'retry' and prior not in FAILURES) or (context != 'retry' and prior is not None):
        return None
    key = condition(context,prior)
    for card in cards:
        if card['status']=='review_only' and card['conditions']==[tool,'str_replace',key]:
            return card['id']
    return None


def shell_observations(path):
    # One vote per session and intervening action class. An exit code cannot
    # identify a broken test, a fix, or a request for help.
    observations = defaultdict(Counter)
    with path.open() as rows:
        for line in rows:
            rec = json.loads(line)
            if rec['source']=='nvidia' or rec['split']=='overlap':
                continue
            seen, last = set(), {}
            steps = rec['steps']
            for index, (_, ident, outcome) in enumerate(steps):
                if not ident:
                    continue
                before = last.get(ident)
                last[ident] = index
                if before is None or steps[before][2]!='nonzero':
                    continue
                middle = steps[before+1:index]
                code = ('immediate' if not middle else
                        'with_edit' if any(s[0] in ('edit','write') for s in middle) else
                        'read_only' if all(s[0]=='read' for s in middle) else 'other')
                if code not in seen:
                    seen.add(code)
                    observations[rec['split']+'/'+code][outcome] += 1
    return dict(observations)


def mine(root):
    report = checked(root)
    triggers, repairs, totals, excluded = aggregate(root/'repair/events.jsonl')
    chosen = select(triggers,repairs)
    cards = [candidate(s,triggers,repairs,totals) for s in chosen]
    return dict(version=1, productionEligible=False, source=SOURCES['nebius'],
                provenance=dict(report['provenance'],events=report['events'],miner=fingerprint(Path(__file__))),
                candidates=cards, excluded=dict(excluded), populations=dict(totals),
                trainContexts={k:dict(v.labels) for (s,k),v in triggers.items() if s=='train'},
                trainRepairs={'/'.join(k[1:]):v.evidence('edited') for k,v in repairs.items()
                              if k[0]=='train' and v.labels},
                shellProxy=shell_observations(root/'normalized/sessions.jsonl'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('root',type=Path)
    parser.add_argument('--check',action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    result = mine(args.root)
    dest = args.root/'lessons'
    path = dest/'candidates.json'
    if args.check:
        if json.loads(path.read_text()) != result:
            raise ValueError('Candidate replay mismatch')
    else:
        dest.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest) as tmp:
            stage = Path(tmp)/'candidates.json'
            stage.write_text(json.dumps(result,sort_keys=True,indent=2)+'\n')
            stage.replace(path)
    for card in result['candidates']:
        print(card['id'],card['status'],card['technique'],
              [(s,v['correct'],v['count']) for s,v in card['triggerEvidence'].items()])
