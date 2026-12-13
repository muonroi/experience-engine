'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const rules = require('../../.experience/src/evidence-rules');

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ee-rule-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'challenges/sample/refunit');
  const store = path.join(root, 'store');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(root, 'shipd-verify'));
  const checker = path.join(root, 'shipd-verify/decision_basis_check.py');
  fs.writeFileSync(checker, [
    'import sys,pathlib',
    'assert sys.argv[2:]==["--after-id","X1","--quiet"]',
    's=(pathlib.Path(sys.argv[1])/"refunit/DECISIONS.tsv").read_text()',
    'print("DECISION LOG sample: 44 row(s) since 2026-12-08, "+s)',
    'sys.exit(1 if "FLAG" in s else 0)',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'BASIS_CHECK_FROM'), 'X1');
  const update = s => fs.writeFileSync(path.join(dir, 'DECISIONS.tsv'), s);
  update('every one states a basis');
  const pin = createHash('sha256').update(fs.readFileSync(checker)).digest('hex');
  const data = { cwd: root, session_id: 'c1', hook_event_name: 'UserPromptSubmit' };
  const call = (prompt, changes = {}, now = Date.now()) => rules.turn(root, store, { ...data, prompt, ...changes }, pin, now);
  return { root, store, data, call, update, checker, pin };
}

test('quiet clean turns, focused context, cooldown, compact reset and no private input', t => {
  const { root, store, call } = setup(t);
  const now = Date.now();
  assert.match(call('hello PRIVATE'), /E14.*E15.*E16/);
  assert.equal(call('status'), '');
  assert.equal(call('<task-notification>select patch</task-notification>'), '');
  assert.match(call('Chốt bản vá để submit PRIVATE', {}, now + 100), /E16.*NO-BASIS/);
  assert.equal(call('Chốt bản vá để submit PRIVATE', {}, now + 200), '');
  assert.match(call('Chốt bản vá để submit', {}, now + 3600000), /E16/);
  assert.match(call('verify partner measurements'), /E14.*NOT VERIFIED/);
  assert.match(call('check sub-agent behavior'), /E15.*isolated/);
  assert.equal(call('hello', { agent_id: 'child' }), '');
  assert.equal(call('hello', { cwd: os.tmpdir() }), '');
  assert.equal(call('hello', { session_id: '' }), '');
  assert.match(call('hello', { session_id: 'c2' }), /E14/);
  rules.resume(root, store, 'c1');
  assert.match(call('continue'), /E14.*E15.*E16/);
  assert.equal(call('continue'), '');
  for (const f of fs.readdirSync(store)) assert.doesNotMatch(fs.readFileSync(path.join(store, f),'utf8'), /PRIVATE|c1|partner measurements/);
});

test('flag changes interrupt even quiet turns, suppress duplicates, clear on repair, fail visibly', t => {
  const { call, update, checker } = setup(t);
  call('hello');
  const issue = '1 FLAG(S) without a stated basis: X22(E16) PRIVATE';
  update(issue);
  assert.match(call('status'), /X22\(E16\)/);
  assert.equal(call('status'), '');
  update(issue.replace('X22', 'X23'));
  const message = call('status');
  assert.match(message, /X23/);
  assert.doesNotMatch(message, /PRIVATE/);
  update('every one states a basis');
  assert.equal(call('status'), '');
  update(issue);
  assert.match(call('status'), /X22/);
  fs.writeFileSync(checker, 'raise RuntimeError("PRIVATE")');
  assert.match(call('status'), /unavailable/);
  assert.equal(call('status'), '');
});

test('AGY entry, one conversation, one turn and scoped publication events', t => {
  const { root, store, pin } = setup(t);
  const data = { cwd: root, workspacePaths: [root], hookEventName: 'PreInvocation', conversationId: 'a',
    lastUserInput: 'continue', invocationNum: 0, initialNumSteps: 23 };
  const invoke = changes => rules.turn(root, store, { ...data, ...changes }, pin);
  for (const bad of [{ invocationNum: 1 }, { workspacePaths: [] }, { agentType: 'reviewer' },
    { parentConversationId: 'b' }, { lastUserInput: 'blind review' }]) assert.equal(invoke(bad), '');
  assert.match(invoke({}), /E14/);
  assert.equal(invoke({}), '');
  const action = (text, session = 'agy:a', mode = 'defer') => rules.publication(root, store, session, root, 'Bash', {command:text}, mode);
  const dest = ' >> .planning/agent-channel/CHANNEL.md';
  const cmd = "printf 'partner confirms a pass, adopt this patch'" + dest;
  assert.equal(action(cmd, 'agy:other'), '');
  assert.equal(action(cmd.replace('CHANNEL', 'OTHER')), '');
  assert.equal(action('cat .planning/agent-channel/CHANNEL.md'), '');
  assert.equal(action("printf 'REPORTED BY partner, NOT VERIFIED'" + dest), '');
  assert.equal(rules.consume(root, store, 'agy:a'), '');
  assert.equal(action(cmd), '');
  assert.match(rules.consume(root, store, 'agy:a'), /E14/);
  assert.equal(rules.consume(root, store, 'agy:a'), '');
  action(cmd);
  assert.equal(rules.consume(root, store, 'agy:a'), '');
  assert.match(action("printf 'sub-agent says behavior passes'" + dest,'agy:a',''), /E15/);
});

test('adapter observation is separate from delivery and requires a scoped policy turn', t => {
  const { root, store, pin } = setup(t);
  rules.pulse(root, store, 'agy:test', 'PreInvocation');
  assert.equal(fs.existsSync(store), false);
  const data = { workspacePaths: [root], hookEventName: 'PreInvocation', conversationId: 'test', invocationNum: 0 };
  assert.match(rules.turn(root, store, data, pin), /E14/);
  rules.pulse(root, store, 'agy:test', 'PreInvocation');
  rules.pulse(root, store, 'agy:test', 'PostToolUse');
  const pulse = fs.readdirSync(store).find(name => name.endsWith('.pulse'));
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(store,pulse),'utf8'))), ['PreInvocation', 'PostToolUse']);
  assert.equal(rules.consume(root, store, 'agy:test'), '');
});

test('empty native workspace requires a matching AGY parent, resumed ID and profile artifact', t => {
  const { root } = setup(t);
  const id = '88888888-aaaa-4444-bbbb-123456789abc';
  const home = path.join(root, 'profile');
  const artifact = path.join(home, '.gemini/antigravity-cli/brain', id);
  fs.mkdirSync(artifact, { recursive: true });
  const data = { conversationId: id, cwd: '', workspacePaths: [], artifactDirectoryPath: artifact };
  const parent = { home, cwd: root, args: ['agy', '--conversation', id, '--mode', 'auto'], trusted: true };
  const resolve = (change, identity = {}) => rules.agyWorkspace({ ...data, ...change }, () => ({ ...parent, ...identity }));
  assert.equal(resolve({}), root);
  assert.equal(resolve({}, { args: ['agy', '--resume', id] }), root);
  for (const variation of [{ workspacePaths: undefined }, { workspacePaths: [root, root] }, { cwd: root },
    { artifactDirectoryPath: root }, { artifactDirectoryPath: undefined }, { conversationId: '../other' },
    { conversationId: '00000000-0000-4000-a000-000000000000' }]) {
    assert.equal(resolve(variation), '');
  }
  for (const invalid of [{ trusted: false }, { args: ['agy', '--continue'] }, { home: root },
    { args: ['agy', '--conversation', id, '--resume', 'other'] }, { args: ['agy', '--conversation', 'other'] }]) {
    assert.equal(resolve({}, invalid), '');
  }
  assert.equal(rules.agyWorkspace(data, () => { throw Error('not available'); }), '');
  assert.equal(rules.agyWorkspace({ ...data, workspacePaths: [root] }, () => { throw Error(); }), root);
  assert.equal(rules.agyWorkspace({ ...data, workspacePaths: [root], cwd: home }), '');
});

test('a pulse in an observed binding does not require a prior evidence delivery or turn', t => {
  const { root, store } = setup(t);
  const key = createHash('sha256').update(root).digest('hex');
  fs.mkdirSync(store);
  const cfg = path.join(store, key + '.json');
  for (const binding of [{ observe: false, until: Date.now()+60000 }, { observe: true, until: 1 }]) {
    fs.writeFileSync(cfg, JSON.stringify(binding));
    rules.pulse(root, store, 'agy:s1', 'PostToolUse');
    assert.deepEqual(fs.readdirSync(store), [key+'.json']);
  }
  fs.writeFileSync(cfg, JSON.stringify({ observe: true, until: Date.now()+60000 }));
  rules.pulse(root, store, 'agy:s1', 'PostToolUse');
  assert.equal(fs.readdirSync(store).filter(n => n.endsWith('.pulse')).length, 1);
  assert.equal(fs.readdirSync(store).filter(n => n.endsWith('.rules')).length, 0);
});

test('AGY literal channel assignments and dated heredocs are parsed without execution', t => {
  const { root, store, pin } = setup(t);
  const channel = root + '/.planning/agent-channel/CHANNEL.md';
  const append = 'cat >> "$CH" <<\'END\'\npartner confirms a pass\nEND';
  const assign = 'CH=' + channel + '\n';
  const date = 'TS=$(date -u +%Y%m%d%H:%M)\n';
  const direct = 'cat >> ' + channel + ' <<EOF\npartner confirms a pass\nEOF';
  const send = cmd => rules.publication(root, store, 'agy:x', root, 'Bash', {command:cmd}, 'defer');
  const consume = () => rules.consume(root, store, 'agy:x');
  rules.turn(root, store, {workspacePaths:[root], hookEventName:'PreInvocation',
    conversationId:'x', invocationNum:0}, pin);
  for (const bad of [append, assign.replace('CHANNEL','OTHER') + append,
    assign + append.replace('$CH','$BAD'), assign + append.slice(0,-3),
    'X=$(echo bogus)\n'+direct, assign + append.replace('confirms','NOT VERIFIED'),
    'cat <<TEXT\n'+assign+append+'\nTEXT', 'cd /tmp\n'+direct,
    assign + append.replace('confirms','measured'),assign+append.replace('>>','>')]) {
    send(bad);
    assert.equal(consume(),'');
  }
  send(assign + append);
  assert.match(consume(),/E14/);
  assert.equal(consume(),'');
  send(date + direct.replace('partner confirms a pass','update')+'\n'+direct.replace('partner confirms','sub-agent reports'));
  assert.match(consume(),/E15/);
  assert.equal(consume(),'');
});
