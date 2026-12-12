'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { audit } = require('../../tools/exp-pretool-audit');
const base = { callScope: 'a'.repeat(32), sourceSession: 'sess-private', runtime: 'codex-windows',
  tool: 'Bash', toolUseId: 'call-private', inputHash: '1'.repeat(16) };
const pre = (extra = {}) => ({ ...base, op: 'intercept', stage: 'search_done', hookEvent: 'PreToolUse',
  preTool: {}, hasResult: false, surfacedCount: 0, ...extra });
const post = (extra = {}) => ({ ...base, op: 'posttool', hookEvent: 'PostToolUse', runtime: 'codex', failure: 'ok', ...extra });
test('reverse completion, retries and reused IDs stay in the correct session and scope', () => {
  const b = { toolUseId: 'second' }, c = { sourceSession: 'other' }, d = { callScope: 'b'.repeat(32) };
  const rows = [pre(), pre(b), post({ ...b, failure: 'unknown' }), post(), post(), pre(),
    post({ ...c, failure: 'fail', hookEvent: 'PostToolUseFailure' }), pre(c), pre(d)];
  const r = audit(rows).total;
  assert.deepEqual([r.paired, r.ok, r.fail, r.unknown, r.noPost, r.duplicates, r.sessions], [3,1,1,1,1,2,3]);
  assert.equal(r.coverage, 3/4);
  assert.equal(r.strictCoverage, 2/3);
  assert.equal(r.uniqueJoinRate, 1);
  assert.deepEqual(audit(rows.reverse()).total, r);
});
test('contradiction, reused ID, mismatched tool and mismatched hash are quarantined', () => {
  for (const rest of [[post(),post({ failure: 'fail' })], [post({ tool: 'Edit' })],
    [post({ inputHash: '2'.repeat(16) })], [post(),pre({ surfacedCount: 1 })],
    [post({ hookEvent: 'PostToolUseFailure', failure: 'ok' })]]) {
    const r = audit([pre(), ...rest]).total;
    assert.equal(r.conflicts, 1);
    assert.equal(r.paired, 0);
    assert.equal(r.uniqueJoinRate, 0);
  }
});
test('no inferred matches between users, runtimes, missing IDs or partial calls', () => {
  const r = audit([pre(), post({ runtime: 'claude-code' }), pre({ toolUseId: '' }), post({ callScope: undefined }),
    pre({ inputHash: null }), post({ toolUseId: 'timeout' }), pre({ sourceSession: 'ee-smoke-skip' }),
    post({ probe: true }), pre({ tool: 'UserPrompt' }), pre({ hookEvent: 'PostToolBatch' }),
    { op: 'intercept', stage: 'search_done', tool: 'Bash' }]);
  assert.deepEqual([r.total.noPost, r.total.noPre, r.total.missingPreKey, r.total.missingPostKey], [1,2,3,1]);
  assert.equal(r.total.coverage, 0);
  assert.equal(r.total.uniqueJoinRate, null);
  assert.equal(r.excludedProbes, 2);
});
test('local post hook and CLI never echo private data or trust legacy keywords', () => {
  const rows = [pre({ query: 'private-text' }), post({ op: 'hook', hook: 'interceptor-post',
    stage: 'parsed', toolOutcome: 'success', failure: undefined })];
  const text = execFileSync(process.execPath, [require.resolve('../../tools/exp-pretool-audit'), '-'],
    { input: rows.map(r => JSON.stringify(r)).join('\n') + '\n{broken\n', encoding: 'utf8' });
  assert.doesNotMatch(text, /private|11111111|aaaaaaaa/);
  assert.equal(JSON.parse(text).total.unknown, 1);
  assert.equal(JSON.parse(text).malformed, 1);
});
