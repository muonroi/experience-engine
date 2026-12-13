#!/usr/bin/env python3
"""Read-only, local Shipd session comparison. Only counts and timestamps leave this process."""
import argparse
from collections import Counter
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3
import sys


def varint(data, pos):
    value = 0
    for shift in range(0, 70, 7):
        byte = data[pos]
        pos += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, pos
    raise ValueError('invalid varint')


def fields(data):
    """Read only length-delimited and scalar fields in the observed AGY format."""
    pos = 0
    while pos < len(data):
        key, pos = varint(data, pos)
        wire = key & 7
        if wire == 0:
            value, pos = varint(data, pos)
        elif wire == 2:
            size, pos = varint(data, pos)
            value = data[pos:pos + size]
            pos += size
        elif wire in (1, 5):
            pos += 8 if wire == 1 else 4
            value = None
        else:
            raise ValueError('unsupported wire type')
        if pos > len(data) or key < 8:
            raise ValueError('bad field')
        yield key >> 3, value


def field(data, number):
    return next((value for key, value in fields(data) if key == number), b'')


def agy(folder, session, since):
    db = (folder / 'conversations' / (session + '.db')).resolve(strict=True)
    with sqlite3.connect(db.as_uri() + '?mode=ro', uri=True, timeout=2) as conn:
        conn.execute('pragma query_only=on')
        # Read metadata before large payloads. Never copy a live database or WAL.
        first = None
        for idx, meta in conn.execute('select idx,metadata from steps order by idx desc'):
            ts = field(field(meta, 1), 1)
            if not isinstance(ts, int):
                raise ValueError('unknown timestamp')
            if ts < since - 60:
                break
            first = idx
        if first is not None:
            query = 'select step_type,status,metadata,step_payload from steps where idx>=? order by idx'
            for kind, status, meta, body in conn.execute(query, (first,)):
                ts = field(field(meta, 1), 1)
                if ts < since:
                    continue
                if kind == 23:
                    yield ts, 'compact', ''
                elif kind == 101:
                    event = field(body, 114)
                    if b'hook' in field(event, 3):
                        yield ts, 'receipt', field(event, 1).decode('utf8', 'replace')
                elif kind == 132:
                    args = {field(v, 1): field(v, 2) for k, v in fields(field(body, 140)) if k == 1}
                    if b'CommandLine' in args:
                        yield ts, 'tool' if status == 3 else 'attempt', args[b'CommandLine'].decode('utf8', 'replace')
    for line in (folder / 'history.jsonl').open(encoding='utf8'):
        item = json.loads(line)
        if item.get('conversationId') == session and item['timestamp'] / 1000 >= since:
            yield item['timestamp'] / 1000, 'owner', item.get('display', '')


def claude(file, since):
    commands = {}
    for line in file.open(encoding='utf8'):
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get('sessionId') != file.stem or event.get('isSidechain') or event.get('agentId') or not event.get('timestamp'):
            continue
        ts = datetime.fromisoformat(event['timestamp'].replace('Z', '+00:00')).timestamp()
        if ts < since:
            continue
        msg = event.get('message', {}).get('content')
        att = event.get('attachment', {})
        if event.get('subtype') == 'compact_boundary':
            yield ts, 'compact', ''
        elif event.get('type') == 'attachment' and att.get('type') == 'hook_additional_context':
            text = att.get('content', '')
            yield ts, 'receipt', '\n'.join(text) if isinstance(text, list) else text
        elif event.get('type') == 'user' and event.get('turnOrigin') == 'human' and isinstance(msg, str):
            yield ts, 'owner', msg
        elif isinstance(msg, list):
            for block in msg:
                if block.get('type') == 'tool_use' and block.get('name') == 'Bash' and event['type'] == 'assistant':
                    commands[block['id']] = (ts, block['input'].get('command', ''))
                if block.get('type') == 'tool_result' and block.get('tool_use_id') in commands and event['type'] == 'user':
                    start, cmd = commands.pop(block['tool_use_id'])
                    if block.get('is_error') is False:
                        yield ts, 'tool', cmd
                    else:
                        yield start, 'attempt', cmd
    for ts, cmd in commands.values():
        yield ts, 'attempt', cmd


def summarize(events, until):
    totals = Counter({key: 0 for key in ('commands', 'old_reminders', 'evidence_receipts', 'pilot_receipts',
                                         'compacts', 'handoffs', 'post_compact_receipts', 'owner_signals',
                                         'offline_test_commands', 'checks_after_hint_before_signal',
                                         'distinct_flagged_rows', 'repeat_rule_new_rows',
                                         'project_receipts', 'revision_receipts')})
    pending = recovery = None
    flags = set()
    for ts, event, text in sorted(events, key=lambda e: e[0]):
        if ts > until:
            break
        if event == 'compact':
            totals['compacts'] += 1
            recovery = ts
            pending = None
        elif event == 'owner':
            totals['owner_messages'] += 1
            if re.search(r'quên|nhớ|đo lại|đọc lại|forgot|recheck|remember|nhắc', text, re.I) and re.search(
                    r'E1[456]|bằng chứng|hard.?rule|số liệu|căn cứ|evidence|measurement', text, re.I):
                totals['owner_signals'] += 1
                pending = None
        elif event == 'receipt':
            if 'EVIDENCE RULE IN FORCE' in text:
                totals['old_reminders'] += 1
            policy = '[EE · evidence]' in text
            project = bool(re.search(r'\[EE · project experience\].*?\[id:[0-9a-f]{8} col:experience-(behavioral|selfqa)\]', text, re.I))
            totals['project_receipts'] += int(project)
            pilot = re.search(r'\[EE · (before this decision|pending checks from an earlier attempt|decision handoff)\]', text)
            if policy:
                totals['evidence_receipts'] += 1
                for row, rule in re.findall(r'\b([A-Z]+\d+)\((E14|E16|SHAPE)\)', text):
                    if (row, rule) not in flags:
                        totals['repeat_rule_new_rows'] += int(any(r == rule for _, r in flags))
                        flags.add((row, rule))
                        totals['distinct_flagged_rows'] += 1
            if pilot and re.search(r'\[check [0-9a-f]{24}\]', text):
                totals['pilot_receipts'] += 1
                totals['revision_receipts'] += int(bool(re.search(r'\[X\d+ → X\d+\] r\d+[a-z]?\b', text)))
                totals['handoffs'] += int(pilot[1] == 'decision handoff')
            elif not policy and not project:
                continue
            if recovery is not None and ts - recovery <= 600:
                totals['post_compact_receipts'] += 1
                recovery = None
            pending = ts
        elif event in ('attempt', 'tool'):
            totals['commands'] += 1
            if event == 'tool' and re.search(
                    r'(?:^|[;&\n])\s*(?:docker|podman)\s+run\s+(?=[^;\n]*--net(?:work)?[= ]none\b)[^;\n]*\btest\.sh\s+(?:base|new)\b', text):
                totals['offline_test_commands'] += 1
                if pending is not None and 0 < ts - pending <= 1800:
                    totals['checks_after_hint_before_signal'] += 1
                    pending = None
    return dict(totals)


def self_test():
    hint = '[EE · evidence] X22(E16)'
    cmd = 'docker run --network=none image ./test.sh base'
    events = [(1, 'compact', ''), (2, 'receipt', hint), (3, 'attempt', cmd), (4, 'tool', cmd),
              (5, 'receipt', hint), (6, 'owner', 'nhớ bằng chứng'), (7, 'tool', cmd),
              (8, 'receipt', '[EE · evidence] X23(E16)'), (9, 'tool', 'echo ' + cmd), (10, 'receipt', hint)]
    counts = summarize(events, 9)
    assert summarize([(1, 'receipt', '[EE · project experience] test [id:12345678 col:experience-behavioral]')], 1)['project_receipts'] == 1
    assert summarize([(1, 'receipt', '[EE · decision handoff] [X8 → X9] r11b [check '+ 'a'*24 +']')], 1)['revision_receipts'] == 1
    assert counts['evidence_receipts'] == 3 and counts['repeat_rule_new_rows'] == 1
    assert counts['checks_after_hint_before_signal'] == counts['post_compact_receipts'] == 1
    assert counts['offline_test_commands'] == 2 and counts['owner_signals'] == 1
    assert field(b'\x0a\x03abc', 1) == b'abc'
    print('audit counters, time cut, duplicate flags, reminders and failed checks passed')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--self-test', action='store_true')
    parser.add_argument('--since', type=int)
    parser.add_argument('--until', type=int)
    parser.add_argument('--claude')
    parser.add_argument('--agy')
    parser.add_argument('--profile', default='p0011')
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    if not args.since or not (args.claude or args.agy) or not re.fullmatch('p[0-9]+', args.profile):
        parser.error('provide --since in epoch seconds and --claude or --agy session prefix')
    home = Path.home()
    root = str(Path.cwd().resolve())
    until = args.until or int(datetime.now(timezone.utc).timestamp())
    profile = home / '.local/share/agy-pool/profiles' / args.profile / '.gemini/antigravity-cli'
    print(json.dumps({'since': args.since, 'until': until}))
    for name, prefix in [('claude', args.claude), ('agy', args.agy)]:
        if not prefix:
            continue
        if not re.fullmatch('[a-f0-9-]{8,36}', prefix):
            raise ValueError()
        folder = home / '.claude/projects' / re.sub('[^a-zA-Z0-9]', '-', root) if name == 'claude' else profile / 'conversations'
        suffix = '.jsonl' if name == 'claude' else '.db'
        file, = folder.glob(prefix + '*' + suffix)
        session = file.stem
        events = claude(file, args.since) if name == 'claude' else agy(profile, session, args.since)
        counts = summarize(events, until)
        key = json.dumps([root, ('agy:' if name == 'agy' else '') + session], separators=(',', ':'))
        store = home / '.experience/decision-cases' / (sha256(key.encode()).hexdigest() + '.rules')
        counts['last_rule_check_ms'] = json.loads(store.read_text()).get('checked') if store.exists() else None
        pulse = Path(str(store) + '.pulse')
        if name == 'agy':
            counts['adapter_last_seen_ms'] = json.loads(pulse.read_text()) if pulse.exists() else {}
        print(json.dumps({name: session[:8], **counts}))


if __name__ == '__main__':
    try:
        main()
    except (OSError, sqlite3.Error, ValueError, TypeError, IndexError, KeyError, AttributeError):
        sys.exit('Cannot read the selected session or its format. No conclusions for that session.')
