'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { prepare, evaluate } = require('../../tools/exp-pretool-baseline');
const a = 'a'.repeat(32), b = 'b'.repeat(32), absent = 'c'.repeat(32);
const pool = [{ ref: a, cosine: .91, effective: .26 }, { ref: b, cosine: .61, effective: .62 }];
function row(id, first = null, candidates = pool) {
  return { op: 'intercept', stage: 'search_done', hookEvent: 'PreToolUse', runtime: 'codex',
    ts: '2026-12-12T00:00:00.000Z', callScope: 'f'.repeat(32), sourceSession: 'private-' + id,
    toolUseId: 'tool-' + id, tool: 'Bash', project_slug: 'secret-project', query: 'sensitive-command',
    inputHash: '1'.repeat(16), preToolSample: { version: 1, candidates, first } };
}
test('paired rankings use one pool, distinguish retrieval misses, abstentions and no labels', () => {
  const set = prepare([row(1,b),row(2),row(3,null,[]),row(4,'OUT_OF_POOL'),row(5)]);
  const labels = [a,'NO_HINT',absent,b,'UNKNOWN'].map((expected,i) =>
    ({ caseId: set.cases[i].caseId, expected, split: 'test' }));
  const r = evaluate(set, labels).splits.test;
  assert.equal(r.positive, 2);
  assert.equal(r.retrievalMiss, 1);
  assert.equal(r.recallAtK, .5);
  assert.equal(r.observed.precisionAt1, 0);
  assert.equal(r.cosine.precisionAt1, .5);
  assert.equal(r.effective.precisionAt1, 0);
  assert.equal(r.cosine.noHintError, 1);
  assert.equal(r.observed.noHintError, 0);
  assert.equal(r.cosine.coverage, 2/3);
  assert.equal(r.observed.coverage, 1/3);
  assert.equal(evaluate(set, []).splits.test.cosine.precisionAt1, null);
});
test('duplicate rows collapse, conflicting or invalid pools and probes stay out', () => {
  const r = prepare([row(1),row(1),row(2,a),row(2,b),row(3,a,[]),
    row(4,null,[pool[0],pool[0]]),{ ...row(5), probe:true },{ ...row(6),sourceSession:'ee-smoke-x' }]);
  assert.equal(r.cases.length, 1);
  assert.equal(r.conflicts, 1);
  assert.equal(r.invalid, 2);
  assert.equal(r.duplicates, 1);
  assert.equal(r.probes, 2);
});
test('case changes invalidate labels, one session cannot appear on both sides', () => {
  const set = prepare([row(1), { ...row(2),sourceSession:'private-1' }]);
  const labels = set.cases.map(({caseId},i)=>({caseId, expected:a, split:i?'test':'train'}));
  assert.throws(()=>evaluate(set,labels), /session/);
  assert.throws(()=>evaluate(set,[labels[0],labels[0]]), /duplicate/);
  assert.throws(()=>evaluate(prepare([row(1,null,[])]),[labels[0]]), /unknown case/);
  assert.throws(()=>evaluate(set,[{...labels[0],expected:'ignored'}]), /label/);
});
test('review shows only blind references, aggregates omit raw input and IDs', () => {
  const run = extra => execFileSync(process.execPath, [require.resolve('../../tools/exp-pretool-baseline'), ...extra, '-'],
    { input: JSON.stringify(row(1,b))+'\n', encoding:'utf8' });
  const pack = run(['--review']);
  assert.doesNotMatch(pack,/secret|private|sensitive|effective|cosine|0\.91|first|tool-1/);
  assert.deepEqual(JSON.parse(pack).choices.sort(),[a,b]);
  const report = run([]);
  assert.doesNotMatch(report,/secret|private|sensitive|aaaaaa|bbbbbb|tool-1/);
  assert.equal(JSON.parse(report).readyForTraining, undefined);
});

test('later training input cannot leak into an earlier evaluation fold', () => {
  const set = prepare([{ ...row(1), ts: '2026-12-13T00:00:00Z' }, row(2)]);
  const labels = set.cases.map(({ caseId },i) => ({ caseId, split:i?'test':'train', expected:'NO_HINT' }));
  assert.throws(() => evaluate(set, labels), /overlap/);
  assert.equal(evaluate(set, labels.reverse().map((l,i)=>({ ...l,split:i?'test':'train' }))).splits.test.labeled, 1);
});

test('activity damage is counted while malformed labels are rejected', () => {
  const cli = require.resolve('../../tools/exp-pretool-baseline');
  const damaged = 'bad-private-json\nnull\n' + JSON.stringify(row(1)) + '\n';
  const result = execFileSync(process.execPath, [cli,'-'], { input: damaged, encoding: 'utf8' });
  assert.equal(JSON.parse(result).malformed, 2);
  assert.equal(JSON.parse(result).samples, 1);
  assert.doesNotMatch(result, /bad-private-json/);
  const badLabels = require('node:child_process').spawnSync(process.execPath, [cli,'--labels',__filename,'-'],
    { input: JSON.stringify(row(1)), encoding:'utf8' });
  assert.notEqual(badLabels.status, 0);
  assert.match(badLabels.stderr, /invalid label JSONL/);
});
