'use strict';

// Strict outcome classifier for the lift experiment (spec §3 A0.2, §5
// "Classifier"). The property that matters: explicit signals only — output text
// is never read, so keyword-only output can be 'ok' or 'unknown' but never 'fail'.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  classifyToolFailure, inputHash, isMutatingTool, detectHookRuntime, stableStringify,
} = require(path.join(__dirname, '..', '..', '.experience', 'src', 'tool-outcome.js'));

const CASES = [
  // [label, input, expected]
  ['Claude Code PostToolUseFailure event', { hookEvent: 'PostToolUseFailure', toolName: 'Bash', toolResponse: {} }, 'fail'],
  ['Claude Code Bash success with exit_code 0', { hookEvent: 'PostToolUse', toolName: 'Bash', toolResponse: { stdout: 'ok', stderr: '', exit_code: 0 }, runtime: 'claude-code' }, 'ok'],
  ['Bash non-zero exit_code', { hookEvent: 'PostToolUse', toolName: 'Bash', toolResponse: { stdout: '', stderr: 'boom', exit_code: 2 } }, 'fail'],
  ['camelCase exitCode non-zero', { toolName: 'Bash', toolResponse: { exitCode: 1 } }, 'fail'],
  ['numeric-string exit code', { toolName: 'Bash', toolResponse: { exit_code: '127' } }, 'fail'],
  ['non-numeric exit code is no signal', { toolName: 'Bash', toolResponse: { exit_code: 'n/a' } }, 'unknown'],
  ['is_error true', { toolName: 'Edit', toolResponse: { is_error: true } }, 'fail'],
  ['is_error false', { toolName: 'Edit', toolResponse: { is_error: false } }, 'ok'],
  ['interrupted true', { toolName: 'Bash', toolResponse: { interrupted: true, stdout: '' } }, 'fail'],
  ['non-empty error field', { toolName: 'Write', toolResponse: { error: 'EACCES: permission denied' } }, 'fail'],
  ['empty error field is no signal', { toolName: 'Write', toolResponse: { error: '   ' } }, 'unknown'],
  ['Codex {output} with failure words only', { hookEvent: 'PostToolUse', toolName: 'Bash', toolResponse: { output: 'Error: FAILED fatal exception' } }, 'unknown'],
  ['Codex nested metadata.exit_code', { toolName: 'shell', toolResponse: { output: 'x', metadata: { exit_code: 1 } } }, 'fail'],
  ['Codex JSON string with exit 0', { toolName: 'shell', toolResponse: '{"output":"error: none","metadata":{"exit_code":0}}' }, 'ok'],
  ['plain keyword string', { toolName: 'Bash', toolResponse: 'error: something' }, 'unknown'],
  ['keyword output under Claude PostToolUse is ok by contract', { hookEvent: 'PostToolUse', toolName: 'Bash', toolResponse: { stdout: 'ERROR: 3 tests failed' }, runtime: 'claude-code' }, 'ok'],
  ['Claude Edit success shape', { hookEvent: 'PostToolUse', toolName: 'Edit', toolResponse: { filePath: '/x.ts', structuredPatch: [] }, runtime: 'claude-code' }, 'ok'],
  ['same shape from a non-Claude runtime', { hookEvent: 'PostToolUse', toolName: 'Edit', toolResponse: { filePath: '/x.ts' }, runtime: 'codex' }, 'unknown'],
  ['success true', { toolName: 'Write', toolResponse: { success: true } }, 'ok'],
  ['nothing at all', {}, 'unknown'],
];

for (const [label, input, expected] of CASES) {
  test(`classifyToolFailure: ${label} → ${expected}`, () => {
    assert.equal(classifyToolFailure(input), expected);
  });
}

test('classifyToolFailure never returns fail for keyword-only output', () => {
  for (const out of ['error', 'Error:', 'FAIL', 'fatal', 'exception', 'Traceback (most recent call last)']) {
    for (const shape of [out, { output: out }, { stdout: out }, { stderr: out }]) {
      assert.notEqual(classifyToolFailure({ hookEvent: 'PostToolUse', toolName: 'Bash', toolResponse: shape }), 'fail', JSON.stringify(shape));
    }
  }
});

test('inputHash is stable, key-order independent and input-sensitive', () => {
  const a = inputHash('Bash', { command: 'npm test', timeout: 5 });
  assert.equal(a, inputHash('Bash', { timeout: 5, command: 'npm test' }));
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.notEqual(a, inputHash('Bash', { command: 'npm test -- -x', timeout: 5 }));
  assert.notEqual(a, inputHash('Shell', { command: 'npm test', timeout: 5 }));
  assert.equal(inputHash('Edit', undefined), inputHash('Edit', {}));
});

test('stableStringify sorts nested keys and skips undefined', () => {
  assert.equal(stableStringify({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } }), '{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
});

test('isMutatingTool matches the legacy mutating family', () => {
  for (const t of ['Edit', 'Write', 'MultiEdit', 'Bash', 'shell', 'replace_in_file', 'execute_command', 'write_file']) assert.ok(isMutatingTool(t), t);
  for (const t of ['Read', 'Grep', 'UserPrompt', '']) assert.ok(!isMutatingTool(t), t);
});

test('detectHookRuntime: override wins, then Claude/Gemini/Codex env, else null', () => {
  assert.equal(detectHookRuntime('Antigravity', { CLAUDE_PROJECT_DIR: '/x' }), 'antigravity');
  assert.equal(detectHookRuntime(null, { CLAUDE_PROJECT_DIR: '/x' }), 'claude-code');
  assert.equal(detectHookRuntime(null, { CLAUDE_CODE_SESSION_ID: 's' }), 'claude-code');
  assert.equal(detectHookRuntime(null, { GEMINI_SESSION_ID: 's' }), 'gemini');
  assert.equal(detectHookRuntime(null, { CODEX_SESSION_ID: 's' }), 'codex');
  assert.equal(detectHookRuntime(null, {}), null);
});

test('desktop signals identify Codex without trusting IDs alone', () => {
  const data = {session_id:'a-b',turn_id:'turn',transcript_path:'/Users/me/.codex/sessions/2026/rollout-x-a-b.jsonl'};
  assert.equal(detectHookRuntime(null,{},data),'codex');
  assert.equal(detectHookRuntime(null,{}, {...data,session_id:'other'}),null);
  assert.equal(detectHookRuntime('gemini',{},data),'gemini');
  assert.equal(detectHookRuntime(null,{CODEX_THREAD_ID:'a-b'},{session_id:'a-b',turn_id:'t'}),'codex');
});

test('legacy identity affects only untagged pre events, never the outcome', () => {
  const { preToolIdentity,strictOutcome } = require('../../.experience/src/tool-outcome');
  const meta={sourceKind:'codex-hook',sourceRuntime:'codex-windows'};
  const o={toolUseId:'toolu_testtest123'};
  assert.equal(preToolIdentity(meta,o).runtimeEvidence,'legacy_tool_id');
  assert.equal(preToolIdentity(meta,{...o,runtime:'codex'}).runtime,'codex');
  assert.equal(preToolIdentity(meta,{...o,hookEvent:'PostToolUse'}).runtime,'codex-windows');
  assert.equal(preToolIdentity(meta,{toolUseId:'toolu_1'}).runtime,'codex-windows');
  assert.equal(strictOutcome({...o,hookEvent:'PostToolUse'}).failure,'unknown');
});

test('structured shell signals outrank text and preserve failures',()=>{
  const {strictOutcome}=require('../../.experience/src/tool-outcome');
  const input={toolName:'Bash',runtime:'codex',hookEvent:'PostToolUse',toolResponse:'{"exit_code":0}'};
  assert.deepEqual(strictOutcome(input),{failure:'unknown',outcomeEvidence:'text_only'});
  assert.equal(strictOutcome({...input,exitCode:0}).failure,'ok');
  assert.equal(strictOutcome({...input,exitCode:2}).failure,'fail');
  assert.equal(strictOutcome({...input,exitCode:0,toolResponse:{is_error:true}}).failure,'fail');
  assert.equal(strictOutcome({...input,toolResponse:{metadata:{exit_code:1}}}).failure,'fail');
  assert.equal(strictOutcome({...input,exitCode:0,hookEvent:'PostToolUseFailure'}).failure,'fail');
  assert.equal(strictOutcome({...input,runtime:'claude-code',toolResponse:'text'}).outcomeEvidence,'claude_event');
});

test('suggestions bind runtime, session, directory and invocation, with a single consumer', () => {
  const { suggestionName, saveSuggestion, takeSuggestion } = require('../../.experience/src/tool-outcome');
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hint-owner-'));
  const meta = {sourceSession: 's/../1', sourceRuntime: 'codex', sourceKind: 'codex-hook'};
  const name = (m=meta, cwd='/repo', id='first') => suggestionName(m, cwd, 'Bash', {command:'npm test'}, id);
  try {
    assert.equal(name({}), null);
    assert.match(name(), /^suggestion-[a-f0-9]{64}\.json$/);
    const state = {ts:new Date().toISOString(), surfacedIds:[{id:'one'}]};
    saveSuggestion(dir,name(),state);
    for (const other of [name({...meta,sourceSession:'other'}), name({...meta,sourceRuntime:'gemini'}),
      name(meta,'/other'), name(meta,'/repo','second'), suggestionName(meta,'/repo')]) {
      assert.equal(takeSuggestion(dir,other),null);
    }
    assert.equal(takeSuggestion(dir,name(),10000),null);
    assert.deepEqual(takeSuggestion(dir,name()),state);
    assert.equal(takeSuggestion(dir,name()),null);
    assert.deepEqual(fs.readdirSync(dir),[]);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
