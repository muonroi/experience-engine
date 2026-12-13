'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const src = path.resolve(__dirname, '../../.experience');
const cli = path.join(src, 'src/decision-experience.js');
const { mine } = require(cli);
const task = 'challenges/sample';
const rules = '- E15 CONTAINER EVIDENCE FROM SUB-AGENTS: fixture\n- E16 NO DECISION WITHOUT A BASIS: fixture';
const header = 'id\tdate_utc\tdecision\tmeasured_basis\towner_supplied_basis\tnot_measured\tcondition\tstatus';
const row = (id, text, basis, ref = '', missing = '') =>
  [id, '2026-01-01', text, basis, ref, missing, '', 'OPEN'].join('\t');
const first = row('X1', 'reduced suite 12 of 12 A SOLVE 1234abcd', 'initial run PRIVATE');
const next = row('X2', 'NOT A SOLVE. 1234abcd test.sh base failed', 'container run', 'X1');
const audit = row('X3', 'reading only 15 survivors UNMEASURED', 'audit', '', 'result.tsv');
const result = row('X4', '14 survivors measured in containers EVIDENCE=YES', 'result.tsv');
const log = [header, first, next, audit, result].join('\n');
const checklist = task + '/PREPRESS_CHECKLIST_v2.md';
const ledger = task + '/refunit/DECISIONS.tsv';

test('candidate extraction requires linked, unambiguous evidence, never inferred resolution', () => {
  assert.deepEqual(mine(log).map(x => [x.kind, x.expected, x.reported]), [
    ['base-regression', undefined, undefined], ['coverage-review', 15, 14],
  ]);
  for (const bad of [next.replace('1234abcd', '2345abcd'), next.replace('X1', 'X11'),
    next.replace('container', 'code'), next + '\n' + first, next.replace('failed', 'unknown')]) {
    assert.deepEqual(mine([header, first, bad].join('\n')), []);
  }
  assert.deepEqual(mine([header, next, first, result, audit].join('\n')), []);
  assert.deepEqual(mine([header, audit, result.replace('result.tsv', 'other.tsv')].join('\n')), []);
  assert.throws(() => mine('memory entry'));
});

function setup(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ee-cases-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const home = path.join(temp, 'home');
  const root = path.join(temp, 'samples');
  const exp = path.join(home, '.experience');
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  write(path.join(root, ledger), log);
  const rule = path.join(root, 'shipd-verify/docs/HARD_RULES.md');
  write(rule, rules);
  write(path.join(exp, 'experience-core.js'), 'exports.interceptWithMeta = () => ({ suggestions: "", surfacedIds: [] }); exports.buildProjectBrief = () => null;');
  write(path.join(exp, 'src/experiment.js'), 'exports.holdoutArm = () => ({arm:process.env.TEST_ARM})');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: root, EXPERIENCE_RECALL_NUDGE: '0' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env });
  git('init', '-q');
  git('remote', 'add', 'upstream', 'https://github.com/wrong/sample');
  git('remote', 'add', 'origin', 'git@github.com:owner/sample.git');
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' });
  const report = JSON.parse(run('scan', task));
  assert.equal(report.origin, 'github.com/owner/sample');
  assert.equal(JSON.stringify(report).includes('PRIVATE'), false);
  const activate = () => run('review', task, ...report.cases.map(x => x.key));
  const hook = (event, arm = 'treatment') => {
    const session = !!event.source;
    const input = { session_id: 's1', cwd: root, hook_event_name: session ? 'SessionStart' : 'PreToolUse', ...event };
    const out = execFileSync(process.execPath, [path.join(src, session ? 'interceptor-session.js' : 'interceptor.js')], {
      cwd: root, env: { ...env, TEST_ARM: arm }, input: JSON.stringify(input), encoding: 'utf8',
    });
    const obj = JSON.parse(out || '{}').hookSpecificOutput || {};
    assert.equal(obj.permissionDecision, undefined);
    return obj.additionalContext || '';
  };
  return { activate, git, run, hook, root, rule, exp, report };
}

const write = { tool_name: 'Write', tool_input: { file_path: checklist, content: 'PRIVATE' } };
const compact = { source: 'compact' };

test('real Claude hooks: opt-in, pre-action, dedup, resume, control, dismissal and no raw state', t => {
  const { activate, hook, exp, run } = setup(t);
  assert.equal(hook(write), '');
  activate();
  assert.equal(hook(write, 'control'), '');
  assert.equal(hook({ ...write, agent_id: 'worker' }), '');
  assert.equal(hook(compact), '');
  const message = hook(write);
  assert.match(message, /X1 → X2/);
  assert.match(message, /X3 → X4/);
  assert.doesNotMatch(message, /PRIVATE/);
  assert.equal(hook(write), '');
  assert.equal(hook({ ...compact, session_id: 's2' }), '');
  assert.equal(hook({ source: 'startup' }), '');
  assert.equal(hook(compact, 'control'), '');
  assert.match(hook(compact), /pending checks/);
  assert.equal(hook(compact), '');
  const other = hook({ ...write, session_id: 's2' });
  run('dismiss', other.match(/check (\w+)\]/)[1]);
  assert.equal(hook({ source: 'resume', session_id: 's2' }), '');
  const files = path.join(exp, 'decision-cases');
  for (const file of fs.readdirSync(files)) {
    assert.doesNotMatch(fs.readFileSync(path.join(files, file), 'utf8'), /PRIVATE|PREPRESS|s1|s2|1234abcd/);
  }
  run('disable');
  assert.equal(hook({ ...write, session_id: 's3' }), '');
});

test('exact task and mutation, scoped advice, no read-only or explicit unknown warnings', t => {
  const { hook, activate } = setup(t);
  activate();
  const bash = command => hook({ tool_name: 'Bash', tool_input: { command } });
  const claim = "printf 'reduced suite A SOLVE' >> ";
  assert.equal(bash('tail ' + ledger), '');
  assert.equal(bash(claim + ledger.replace('sample', 'another')), '');
  assert.equal(bash(claim.replace('A SOLVE', 'NOT A SOLVE') + ledger), '');
  assert.equal(bash(claim.replace('A SOLVE', 'A SOLVE test.sh base') + ledger), '');
  assert.equal(bash("printf 'by reading variants UNMEASURED' >> " + ledger), '');
  assert.match(bash('cd ' + task + '; ' + claim + 'refunit/DECISIONS.tsv'), /X1 → X2/);
  const msg = bash('python3 -c \'open("' + ledger + '","a").write("variants by reading")\'');
  assert.match(msg, /X3 → X4/);
  assert.doesNotMatch(msg, /X1 → X2/);
});

test('reject stale evidence, changed owner, symlinks, expiry and corrupt bindings', t => {
  const { root, hook, activate, git, rule, exp } = setup(t);
  activate();
  git('remote', 'set-url', 'origin', 'https://github.com/fork/sample');
  assert.equal(hook(write), '');
  assert.throws(activate);
  git('remote', 'set-url', 'origin', 'https://github.com/owner/sample');
  fs.appendFileSync(rule, ' amendment');
  assert.equal(hook(write), '');
  fs.writeFileSync(rule, rules);
  const file = path.join(root, ledger);
  fs.renameSync(file, file + '.old');
  fs.symlinkSync(file + '.old', file);
  assert.equal(hook(write), '');
  fs.unlinkSync(file);
  fs.writeFileSync(file, log.replace('PRIVATE', 'changed'));
  const text = hook(write);
  assert.doesNotMatch(text, /X1 → X2/);
  assert.match(text, /X3 → X4/);
  const dir = path.join(exp, 'decision-cases');
  const config = path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.json')));
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config)), until: 1 }));
  assert.equal(hook({ ...write, session_id: 'another' }), '');
  fs.writeFileSync(config, '{');
  assert.equal(hook(write), '');
});

test('release reusing a previous measurement keeps the precise open question through compaction', t => {
  const { hook, activate } = setup(t);
  activate();
  const edit = new_string => hook({ tool_name: 'Edit', tool_input: { file_path: ledger, new_string } });
  assert.equal(edit('DECISION: freeze and submit. Checks repeated on B'), '');
  assert.equal(edit('not rerun on B. DECISION: hold release'), '');
  assert.match(edit('DECISION: adopt B into SUBMIT. Check not re-run on B'), /selected version/);
  assert.match(hook(compact), /selected version/);
});

test('compact restores an explicit evidence correction only after matching it to the same open row', t => {
  const { root, hook, activate, exp } = setup(t);
  activate();
  const claim = 'CORRECTION of prior checks. The current inputs were NOT MEASURED on this version.';
  const command = 'r=["X20",D,"("+T+") ' + claim + '","source","","remaining","wait","OPEN"]\nopen("' + ledger + '","a").write("\\t".join(r))';
  const append = { tool_name: 'Bash', tool_input: { command } };
  const file = path.join(root, ledger);
  const saveRow = (body, suffix = '') => fs.writeFileSync(file, log + '\n' + row('X20', '(2026-01-01T10:10Z) ' + body, 'source', '', 'remaining') + suffix);
  assert.equal(hook(append), '');
  assert.equal(hook(compact), '');
  saveRow('different inputs were NOT MEASURED');
  assert.equal(hook(compact), '');
  const resolved = 'RULE E15 findings are now measured. One earlier finding had been UNMEASURED.';
  saveRow(resolved);
  assert.equal(hook({ tool_name: 'Bash', tool_input: { command: command.replace(claim, resolved) } }), '');
  assert.equal(hook(compact), '');
  saveRow(claim);
  assert.equal(hook({ ...compact, session_id: 's2' }), '');
  assert.match(hook(compact), /X20.*not_measured/);
  assert.equal(hook(compact), '');
  assert.equal(hook(append), '');
  saveRow(claim, '\n' + row('X21', 'closed earlier gap', 'output', 'X20').replace('OPEN', 'CLOSED'));
  assert.equal(hook(compact), '');
  saveRow(claim);
  const dir = path.join(exp, 'decision-cases');
  const pending = path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.pending')));
  const state = JSON.parse(fs.readFileSync(pending, 'utf8'));
  assert.ok(!JSON.stringify(state).includes('CORRECTION'));
  state.ref.at -= 7 * 3600000;
  fs.writeFileSync(pending, JSON.stringify(state));
  assert.equal(hook(compact), '');
});

test('owner signals are local, optional, scoped, deduplicated and contain no prompt or outcome label', t => {
  const { activate, hook, exp, root, run, report } = setup(t);
  const signal = (prompt, session_id = 's1', arm = 'treatment') => {
    execFileSync(process.execPath, [path.join(src, 'interceptor-prompt.js')], {
      cwd: root, env: { ...process.env, HOME: path.dirname(exp), USERPROFILE: path.dirname(exp), CLAUDE_PROJECT_DIR: root, TEST_ARM: arm },
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id, prompt }),
      stdio: 'pipe',
    });
  };
  const dir = path.join(exp, 'decision-cases');
  const pending = () => fs.readdirSync(dir).filter(f => f.endsWith('.pending')).map(f => JSON.parse(fs.readFileSync(path.join(dir, f))));
  const reminder = 'Nhớ hard rule 15 và bằng chứng PRIVATE nhé';
  activate();
  hook(write);
  signal(reminder);
  assert.deepEqual(pending()[0].events, []);
  run('review', task, '--observe', report.cases[0].key);
  signal(reminder);
  hook(write);
  signal(reminder, 's2');
  signal(reminder, 's1', 'control');
  signal('Hôm nay cần làm gì');
  const active = () => pending().flatMap(r => r.events).map(e => e[1]);
  assert.deepEqual(active(), ['hint_attempt']);
  signal(reminder);
  signal(reminder);
  hook(compact);
  assert.deepEqual(active(), ['hint_attempt', 'owner_signal', 'restore_attempt']);
  assert.doesNotMatch(JSON.stringify(pending()), /PRIVATE|hard rule/);
});

test('Claude local checks survive a rejected search, except control', t => {
  const { activate, hook, exp } = setup(t);
  activate();
  fs.writeFileSync(path.join(exp, 'experience-core.js'), 'exports.interceptWithMeta = async () => { throw new Error("timeout"); };');
  assert.equal(hook(write, 'control'), '');
  assert.match(hook(write), /X1 → X2/);
});

test('AGY native camelCase and next invocation, session isolation and abstentions', t => {
  const { activate, root, exp, hook } = setup(t);
  activate();
  const call = data => JSON.parse(execFileSync(process.execPath, [path.join(src, 'src/agy-decision.js')], {
    cwd: root, env: { ...process.env, HOME: path.dirname(exp), USERPROFILE: path.dirname(exp) },
    input: JSON.stringify({ cwd: root, workspacePaths: [root], conversationId: 's1', ...data }), encoding: 'utf8',
  }));
  const post = { hookEventName: 'PostToolUse', toolCall: { name: 'write_file', args: { Path: checklist, Content: 'PRIVATE' } } };
  const next = { hookEventName: 'PreInvocation', invocationNum: 1 };
  for (const variation of [{ error: 'failed' }, { isSubagent: true }, { workspacePaths: [] }, { lastUserInput: 'blind review' }]) {
    assert.deepEqual(call({ ...post, ...variation }), {});
    assert.deepEqual(call(next), {});
  }
  assert.deepEqual(call(post), {});
  assert.equal(hook(compact), '');
  assert.deepEqual(call({ ...next, conversationId: 'different' }), {});
  const message = call(next).injectSteps[0].systemMessage.systemMessage;
  assert.match(message, /X1 → X2/);
  assert.doesNotMatch(message, /PRIVATE/);
  assert.deepEqual(call(next), {});
  assert.deepEqual(call(post), {});
  assert.deepEqual(call(next), {});
  assert.deepEqual(require(path.join(src, 'src/agy-decision')).handle({ ...post, conversationId: 's2', cwd: root, workspacePaths: [root] }, () => 'control'), {});
});

test('receipts distinguish actual pilot attachment from successful hook, older text and echo', async () => {
  const { receipts } = require(path.join(src, 'src/decision-receipts'));
  const msg = '[EE · before this decision] [check 1234567890abcdef12345678]';
  const rows = ['hook_success', 'hook_additional_context', 'hook_additional_context'].map((type, i) => ({
    timestamp: '2026-12-12T11:12:00Z', attachment: { type, content: [i === 2 ? 'E15 hard rule' : msg] },
  }));
  rows.push({ ...rows[1], timestamp: '2025-01-01T00:00:00Z' });
  const stats = await receipts(require('node:stream').Readable.from(rows.map(r => JSON.stringify(r) + '\n')), Date.parse('2026-01-01'));
  assert.equal(stats.pilot, 1);
  assert.equal(stats.otherContext, 1);
});

test('compact prefers a confirmed same-session ledger handoff and filters unrelated, untrusted or closed work', t => {
  const { root, exp, hook, run, report } = setup(t);
  const id = '11111111-1111-4111-8111-0123456789ab';
  const dir = path.join(path.dirname(exp), '.claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  const claim = 'PRIVATE candidate review needs measurements on the updated input';
  const active = ['X30', '2026-01-01', claim, 'evidence', 'owner', 'solve rate on PRIVATE trees', 'reverts if PRIVATE', 'ACTIVE'].join('\t');
  const setRow = rowText => fs.writeFileSync(path.join(root, ledger), log + '\n' + rowText);
  setRow(active);
  const command = 'cd ' + path.join(root, task) + "; printf '" + active + "' >> refunit/DECISIONS.tsv";
  const record = (cmd, error = false, overrides = {}) => {
    const info = { sessionId: id, cwd: root, timestamp: new Date().toISOString(), ...overrides };
    const use = { type: 'tool_use', id: 'call1', name: 'Bash', input: { command: cmd } };
    const result = { type: 'tool_result', tool_use_id: 'call1', is_error: error };
    fs.writeFileSync(file, [
      { ...info, type: 'assistant', message: { content: [use] } },
      { ...info, type: 'user', message: { content: [result] } },
    ].map(e => JSON.stringify(e)).join('\n'));
  };
  const request = { ...compact, session_id: id, transcript_path: file };
  fs.writeFileSync(path.join(exp, 'experience-core.js'), 'exports.buildProjectBrief = async () => ({text:"[Project Brief] old"});');
  const generic = () => assert.match(hook(request), /Project Brief/);
  record(command);
  run('review', task, report.cases[0].key);
  generic();
  run('review', task, '--observe', report.cases[0].key);
  assert.doesNotMatch(hook(request, 'control'), /decision handoff/);
  assert.doesNotMatch(hook({ ...request, source: 'startup' }), /decision handoff/);
  assert.doesNotMatch(hook({ ...request, transcript_path: '/tmp/other' }), /decision handoff/);
  for (const override of [{ isSidechain: true }, { sessionId: 'different' }, { timestamp: new Date(0).toISOString() }]) {
    record(command, false, override);
    generic();
  }
  record(command, true);
  generic();
  record(command.replace('sample', 'unrelated'));
  generic();
  record(command);
  setRow(active.replace('ACTIVE', 'CLOSED'));
  generic();
  setRow(active.replace('PRIVATE candidate', 'CHANGED'));
  generic();
  setRow(active);
  const message = hook(request);
  assert.match(message, /decision handoff.*E15.*E16/);
  assert.match(message, /X30 ACTIVE.*solver runs.*rollback/);
  assert.doesNotMatch(message, /PRIVATE|Project Brief/);
  assert.doesNotMatch(hook(request), /decision handoff/);
  run('dismiss', message.match(/check (\w+)\]/)[1]);
  assert.doesNotMatch(hook(request), /decision handoff/);
});

test('decision handoff counts as one Claude pilot receipt', async () => {
  const { receipts } = require(path.join(src, 'src/decision-receipts'));
  const row = { timestamp: new Date().toISOString(), attachment: { type: 'hook_additional_context',
    content: ['[EE · decision handoff] [check 1234567890abcdef12345678]'] } };
  const stats = await receipts(require('node:stream').Readable.from([JSON.stringify(row)]), 0);
  assert.equal(stats.handoffs, 1);
  assert.equal(stats.pilot, 1);
});

function selectionFixture(t) {
  const ctx = setup(t);
  const { root, exp, hook, run, report } = ctx;
  run('review', task, '--observe', ...report.cases.map(c => c.key));
  const id = '22222222-1111-4111-8111-0123456789ab';
  const dir = path.join(path.dirname(exp), '.claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  const compare = 'diff ' + task + '/test_patch_PRIVATE_r10.diff ' + task + '/test_patch_PRIVATE_r11b.diff';
  const results = 'cat ' + task + '/jr-r11b/out/results.tsv';
  const cmd = compare + ' | head; ' + results;
  const line = ['X50', '2026-01-01', 'r11b replaces r10 as the candidate test patch', 'MEASURED suite r11b',
    'owner', 'solve rate on r11b', 'reverts on failure', 'ACTIVE'].join('\\t');
  const append = "cd " + task + "; printf '" + line + "\\n' >> refunit/DECISIONS.tsv; tail refunit/DECISIONS.tsv";
  const record = (command = cmd, error = false, overrides = {}, extra = []) => {
    const common = { sessionId: id, cwd: root, timestamp: new Date().toISOString(), ...overrides };
    fs.writeFileSync(file, [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', is_error: error }] } },
      ...extra,
    ].map(e => JSON.stringify({ ...common, ...e })).join('\n'));
  };
  const pre = (command = append, overrides = {}, arm = 'treatment') => hook({
    tool_name: 'Bash', tool_input: { command }, session_id: id, transcript_path: file, ...overrides,
  }, arm);
  return { ...ctx, record, pre, cmd, compare, results, append, id };
}

test('context joins a recent completed comparison and results to the chosen revision with a specific pending gap', t => {
  const { record, pre, cmd, compare, results, append, exp, id, hook } = selectionFixture(t);
  assert.equal(pre(), '');
  for (const other of [compare, results, cmd.replaceAll(task, 'challenges/other'), cmd.replaceAll('r11b', 'r12'),
    cmd.replace('jr-r11b', 'jr-r10'), 'echo "' + cmd + '"']) {
    record(other);
    assert.equal(pre(), '');
  }
  record(cmd, true);
  assert.equal(pre(), '');
  for (const change of [{ timestamp: new Date(Date.now() - 1800000).toISOString() }, { isSidechain: true },
    { sessionId: 'other' }, { agentId: 'child' }, { timestamp: new Date(Date.now() + 60000).toISOString() }]) {
    record(cmd, false, change);
    assert.equal(pre(), '');
  }
  record(cmd, false, {}, [{ type: 'user', message: { content: 'Stop and review only' } }]);
  assert.equal(pre(), '');
  record();
  for (const other of [append.replace('ACTIVE', 'OPEN'), append.replace('ACTIVE', 'NO-BASIS'),
    append.replace('solve rate on r11b', 'none'), append.replace('solve rate on r11b', 'solve rate on r10'),
    append.replace('replaces', 'does not replace'), append.replace('candidate', 'deferred candidate'), append.replace(task, 'challenges/other'),
    append.replace('r10', 'r12'), append.replace('printf', 'echo'), 'tail ' + ledger]) assert.equal(pre(other), '');
  assert.equal(pre(append, { agent_id: 'child' }), '');
  assert.equal(pre(append, { transcript_path: '/tmp/fake' }), '');
  assert.equal(pre(append, {}, 'control'), '');
  const msg = pre();
  assert.match(msg, /before this decision.*\n.*X1 → X2.*solve rate/);
  assert.doesNotMatch(msg, /PRIVATE|r11b|X3 → X4/);
  assert.equal(pre(), '');
  assert.match(hook({ ...compact, session_id: id }), /solve rate/);
  const store = path.join(exp, 'decision-cases');
  for (const f of fs.readdirSync(store)) assert.doesNotMatch(fs.readFileSync(path.join(store, f), 'utf8'), /PRIVATE|r11b|printf/);
});

test('specific owner selection goal needs matching result activity and expires on a new prompt', t => {
  const { pre, exp, root, id, results, record } = selectionFixture(t);
  const prompt = text => execFileSync(process.execPath, [path.join(src, 'interceptor-prompt.js')], {
    cwd: root, env: { ...process.env, HOME: path.dirname(exp), USERPROFILE: path.dirname(exp), CLAUDE_PROJECT_DIR: root },
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: id, prompt: text }),
    stdio: 'pipe',
  });
  const goal = 'Chọn bản vá r11b để chốt PRIVATE';
  prompt(goal);
  assert.equal(pre(), '');
  record(results);
  for (const other of ['status', 'do not select patch r11b', 'chưa chốt bản vá r11b', 'choose patch r12']) {
    prompt(other);
    assert.equal(pre(), '');
  }
  prompt(goal);
  assert.match(pre(), /solve rate/);
});

test('AGY keeps comparison local, scopes it to the conversation and delivers once on next invocation', t => {
  const { exp, root, cmd, append } = selectionFixture(t);
  const call = data => JSON.parse(execFileSync(process.execPath, [path.join(src, 'src/agy-decision.js')], {
    cwd: root, env: { ...process.env, HOME: path.dirname(exp), USERPROFILE: path.dirname(exp) },
    input: JSON.stringify({ cwd: root, workspacePaths: [root], conversationId: 's1', ...data }), encoding: 'utf8',
  }));
  const post = (CommandLine, overrides = {}) => call({ hookEventName: 'PostToolUse',
    toolCall: { name: 'run_command', args: { CommandLine } }, ...overrides });
  const next = { hookEventName: 'PreInvocation', invocationNum: 1 };
  for (const overrides of [{ error: 'failed' }, { conversationId: 'other' }, { isSubagent: true }]) {
    post(cmd, overrides);
    post(append);
    assert.deepEqual(call(next), {});
  }
  post(cmd);
  assert.deepEqual(call(next), {});
  assert.deepEqual(post(append), {});
  assert.match(JSON.stringify(call(next)), /solve rate/);
  assert.deepEqual(call(next), {});
});

test('comparison and result inspection can span calls but must stay within a single owner turn', t => {
  const { record, pre, compare, results } = selectionFixture(t);
  const output = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: results } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: false }] } },
  ];
  record(compare, false, {}, [{ type: 'user', message: { content: 'new task' } }, ...output]);
  assert.equal(pre(), '');
  record(compare, true, {}, output);
  assert.equal(pre(), '');
  record(compare, false, {}, output);
  assert.match(pre(), /solve rate/);
});

test('Claude scratch aliases must resolve under this session, with no shell expansion', t => {
  const { root, record, id, pre } = selectionFixture(t);
  const scratch = '/tmp/claude-' + process.getuid?.() + '/' + root.replace(/[^a-zA-Z0-9]/g, '-') + '/' + id + '/scratchpad';
  const cmd = 'S=' + scratch + '; O=$S/out; sha256sum $S/fixtures/test_patch_example_r11b.diff | head; ' +
    'diff $S/fixtures/test_patch_example_r10.diff $S/fixtures/test_patch_example_r11b.diff | grep "^[<>]" | head; ' +
    "awk -F'\\t' '{print $1,$3,$4}' $O/jr-r11b/out/results.tsv | head";
  record(cmd.replace(id, 'other'));
  assert.equal(pre(), '');
  record(cmd.replace(scratch, '$(pwd)'));
  assert.equal(pre(), '');
  record(cmd);
  assert.match(pre(), /solve rate/);
});

test('system task notifications preserve the turn, human text with the same tag does not', t => {
  const { record, cmd, pre } = selectionFixture(t);
  const notification = { type: 'user', message: { content: '<task-notification>PRIVATE</task-notification>' } };
  record(cmd, false, {}, [{ ...notification, promptSource: 'queued', turnOrigin: 'human' }]);
  assert.equal(pre(), '');
  record(cmd, false, {}, [{ ...notification, promptSource: 'system', turnOrigin: 'task_notification' }]);
  assert.match(pre(), /solve rate/);
});

const selected = ['X8','2026-12-12','r11b replaces r10 as candidate test patch','MEASURED r11b full suite PRIVATE','','solve rate on r11b','reverts if fail','ACTIVE'].join('\t');
const measured = ['X9','2026-12-13','full check on r11b','MEASURED r11b 12345678abcd pass, 456789abcdef fail','','rate still pending','reverts if fail','ACTIVE'].join('\t');
function prepareContinuity(t, remote=false) {
  const x=setup(t);
  fs.appendFileSync(path.join(x.root,ledger),'\n'+selected+'\n'+measured+'\n');
  x.run('review',task,'--observe',...x.report.cases.map(c=>c.key));
  x.enable=()=>x.run('continuity',task,...(remote?['--agy-remote']:[]));
  return x;
}
const publication = "printf 'adopt r11b as candidate patch, compare r12 before release' >> .planning/agent-channel/CHANNEL.md";
test('derived decision uses two measured rows, restores, deduplicates, dismisses and invalidates',t=>{
  const x=prepareContinuity(t);
  const action={tool_name:'Bash',tool_input:{command:publication}};
  assert.equal(x.hook(action),'');
  x.enable();
  assert.equal(x.hook(action,'control'),'');
  assert.equal(x.hook({...action,agent_id:'helper'}),'');
  assert.equal(x.hook({tool_name:'Bash',tool_input:{command:'echo r11b candidate release'}}),'');
  const initial=x.hook(action);
  assert.match(initial,/X8 → X9.*r11b/);
  assert.doesNotMatch(initial,/PRIVATE/);
  assert.equal(x.hook(action),'');
  assert.equal(x.hook({...compact,session_id:'other'}),'');
  assert.match(x.hook(compact),/decision handoff.*X8 → X9/s);
  assert.equal(x.hook(compact),'');
  x.run('dismiss',initial.match(/check ([a-f0-9]{24})/)[1]);
  assert.equal(x.hook(compact),'');
  const other={...action,session_id:'new'};
  assert.match(x.hook(other),/X8 → X9/);
  fs.appendFileSync(path.join(x.root,ledger),row('X10','solved','new measurements','X9')+'\n');
  assert.equal(x.hook({...compact,session_id:'new'}),'');
  assert.equal(x.hook(action),'');
});
test('no experience from duplicate, unmeasured, closed, unrelated or weak follow-ups',t=>{
  const x=prepareContinuity(t);
  x.enable();
  for(const bad of [measured.replaceAll('r11b','r12'),measured.replace('MEASURED','UNMEASURED'),measured.replace('ACTIVE','CLOSED'),
    measured.replace('fail','unknown'),measured.replace('456789abcdef','12345678abcd'),measured+'\n'+selected]){
    fs.writeFileSync(path.join(x.root,ledger),[log,selected,bad].join('\n'));
    assert.equal(x.hook({tool_name:'Bash',tool_input:{command:publication}}),'');
  }
});

const conversation = 'a1234567-f111-4abc-a000-123456789012';
function nativeClient(x) {
  const home=path.dirname(x.exp);
  const dir=path.join(home,'.gemini/antigravity-cli/conversations');
  fs.mkdirSync(dir,{recursive:true});
  const compact = idx=>execFileSync('python3',['-I','-c',[
    'import sqlite3,sys','c=sqlite3.connect(sys.argv[1])',
    'c.execute("create table if not exists steps(idx integer primary key,step_type integer)")',
    'c.execute("insert into steps values(?,23)",(int(sys.argv[2]),))','c.commit()',
  ].join('\n'),path.join(dir,conversation+'.db'),String(idx)]);
  const call = event=>JSON.parse(execFileSync(process.execPath,[path.join(src,'src/agy-decision.js')],{
    cwd:x.root,env:{...process.env,HOME:home,USERPROFILE:home},
    input:JSON.stringify({conversationId:conversation,cwd:x.root,workspacePaths:[x.root],...event}),encoding:'utf8'
  }));
  const post=cmd=>call({hookEventName:'PostToolUse',toolCall:{name:'run_command',args:{CommandLine:cmd}}});
  const next=()=>call({hookEventName:'PreInvocation',invocationNum:1});
  return {call,post,compact,next};
}
test('native compact restores once after a new step, never on a poll or changed source',t=>{
  const x=prepareContinuity(t); x.enable();
  const a=nativeClient(x);
  a.compact(1);
  assert.deepEqual(a.post(publication),{});
  assert.match(JSON.stringify(a.next()),/X8 → X9/);
  assert.deepEqual(a.next(),{});
  a.compact(5);
  assert.match(JSON.stringify(a.next()),/decision handoff.*X8 → X9/);
  assert.deepEqual(a.next(),{});
  fs.appendFileSync(x.rule,'\nchanged');
  a.compact(11);
  assert.deepEqual(a.next(),{});
});
test('AGY brain query is bounded, scoped, private and respects exclusions and timeout',async()=>{
  const {retrieve}=require(path.join(src,'src/decision-continuity'));
  const options={root:'/home/test/pool/samples',session:'agy:'+conversation,task,slug:'sample',topic:'measurement'};
  const hit={id:'12345678-1234-1234-1234-123456789123',collection:'experience-behavioral',
    scope:{project_slug:'sample'},solution:'Measure test.sh base in an isolated container.'};
  const out={suggestions:hit.solution+' [id:12345678 col:experience-behavioral]',surfacedIds:[hit]};
  const seen=[];
  const client={loadConfig:()=>({projectCheckouts:[{root:options.root,slug:'sample'}]}),
    isRemoteEnabled:()=>true, getHookTimeoutMs:()=>2300, rememberExperimentArm:()=>{},
    requestJson:async(...args)=>{seen.push(args);return out}};
  assert.match(await retrieve({...options,command:'PRIVATE'},client),/project experience/);
  assert.equal(seen[0][1],'/api/intercept');
  assert.equal(seen[0][2].sourceSession,options.session);
  assert.doesNotMatch(JSON.stringify(seen),/PRIVATE/);
  assert.equal(seen[0][3].timeoutMs,2050);
  assert.equal(await retrieve({...options,started:Date.now()-2500},client),'');
  assert.equal(seen.length,1);
  client.getHookTimeoutMs=()=>700;
  await retrieve(options,client);
  assert.equal(seen[1][3].timeoutMs,700);
  for(const bad of [{...hit,projectSlug:'elsewhere'},{...hit,superseded:true},{...hit,scope:null},
    {...hit,solution:'different container result'},{...hit,collection:'static-rules'}]){
    out.surfacedIds=[bad]; assert.equal(await retrieve(options,client),'');
  }
  out.surfacedIds=[hit];out.experiment={arm:'control'};
  assert.equal(await retrieve(options,client),'');
  client.requestJson=async()=>{throw Error('timeout')};
  assert.equal(await retrieve(options,client),'');
});

test('a silent scoped comparison survives compact, without resurrecting a disabled pilot',t=>{
  const x=prepareContinuity(t);x.enable();
  const cmd='python3 '+x.root+'/'+task+'/solver/r11b/compare.py --patch candidate';
  const tool=command=>x.hook({tool_name:'Bash',tool_input:{command}});
  assert.equal(tool(cmd.replace('sample','other')),'');
  assert.equal(x.hook(compact),'');
  assert.equal(tool(cmd),'');
  assert.match(x.hook(compact),/decision handoff.*r11b/s);
  x.run('continuity',task,'--off');
  assert.equal(x.hook({...compact,session_id:'s2'}),'');
});
test('native invocation can restore earlier reviewed checks on a fresh compact step',t=>{
  const x=prepareContinuity(t);x.enable();
  const a=nativeClient(x);
  a.compact(2);
  a.call({hookEventName:'PostToolUse',toolCall:{name:'write_file',args:{Path:checklist,Content:'PRIVATE'}}});
  assert.match(JSON.stringify(a.next()),/X1 → X2/);
  assert.deepEqual(a.next(),{});
  a.compact(8);
  assert.match(JSON.stringify(a.next()),/X1 → X2/);
  assert.deepEqual(a.next(),{});
});

test('native round trip queries once, sends a fixed topic and never sends the shell text',t=>{
  const x=prepareContinuity(t,true);x.enable();
  const program = `
    const client=require(process.argv[1]+'/remote-client');
    const calls=[];
    client.loadConfig=()=>({serverBaseUrl:'local',projectCheckouts:[{root:process.cwd(),slug:'sample'}]});
    client.requestJson=async(method,url,body)=>{
      calls.push(body);
      return {suggestions:'Check the solver runs [id:12345678 col:experience-behavioral]',
        surfacedIds:[{id:'12345678',projectSlug:'sample',collection:'experience-behavioral',solution:'Check the solver runs'}]};
    };
    const agy=require(process.argv[1]+'/src/agy-decision');
    const run=(event,arm='treatment')=>agy.handle({workspacePaths:[process.cwd()],cwd:process.cwd(),conversationId:process.argv[2],...event},()=>arm);
    const post={hookEventName:'PostToolUse',toolCall:{name:'run_command',args:{
      CommandLine:'python3 '+process.cwd()+'/challenges/sample/solver/compare.py --patch candidate PRIVATE'}}};
    const next={hookEventName:'PreInvocation',invocationNum:1};
    (async()=>{
      run(post,'control');
      const control=await run(next);
      run(post);
      const hit=await run(next);
      run(post);
      const duplicate=await run(next);
      console.log(JSON.stringify({control,hit,duplicate,calls}));
    })();`;
  const out=JSON.parse(execFileSync(process.execPath,['-e',program,src,conversation],{
    cwd:x.root,env:{...process.env,HOME:path.dirname(x.exp)},encoding:'utf8'}));
  assert.deepEqual(out.control,{});
  assert.equal(out.calls.length,1);
  assert.match(out.hit.injectSteps[0].systemMessage.systemMessage,/project experience/);
  assert.doesNotMatch(JSON.stringify(out),/PRIVATE|compare\.py/);
  assert.deepEqual(out.duplicate,{});
});

test('a checkout ending in -challenges does not shadow the actual task component',()=>{
  const {activity}=require(path.join(src,'src/decision-continuity'));
  const root='/home/test/agy-v3/shipd-challenges';
  const command='python3 '+root+'/'+task+'/solver/compare.py --patch candidate';
  const run=value=>activity(root,task,root,'Bash',{command:value});
  assert.equal(run(command)?.topic,'selection');
  assert.equal(run(command+' challenges/other/solver'),null);
  assert.equal(run(command.replace('/sample/','/other/')),null);
});
