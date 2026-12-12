'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { candidateFilter, compare } = require('../../tools/exp-recall-shadow');

test('prefilter excludes other projects before K and preserves unindexed candidates for strict checks', () => {
  const original = { must: [{ key: 'user' }], must_not: [{ is_empty: { key: 'json' } }] };
  const before = structuredClone(original);
  const filter = candidateFilter(original, ['1','2'], ' Foo ', true);
  assert.deepEqual(original, before);
  assert.deepEqual(filter.must_not, original.must_not);
  assert.deepEqual(filter.must, [...original.must, { has_id: ['1','2'] }, { should: [
    { key: 'scope_project_slug', match: { value: 'foo' } }, { is_empty: { key: 'scope_project_slug' } }
  ] }]);
  assert.deepEqual(candidateFilter(undefined, ['1'], 'foo', false), { must: [{ has_id: ['1'] }] });
  for (const project of ['any','',null,'ALL','*']) {
    assert.throws(() => candidateFilter({}, ['1'], project, true));
  }
  assert.throws(() => candidateFilter({}, [], 'repo', false));
});

test('paired comparison counts lost, added and retained IDs separately from nonempty queries', async () => {
  const rows = [{n:0},{n:1},{n:2}];
  const r = await compare(rows, async ({n}, scoped) => ({
    candidates: n+1, inProject: 1, atFormat: 1, formatted: 1,
    ids: (scoped ? [['x'],[],['a','c']] : [[],['x'],['a','b']])[n]
  }));
  assert.equal(r.cases,3);
  assert.equal(r.control.nonempty,2);
  assert.equal(r.trial.nonempty,2);
  assert.equal(r.control.candidates,6);
  assert.equal(r.gainedCases,1);
  assert.equal(r.lostCases,1);
  assert.equal(r.added,2);
  assert.equal(r.removed,2);
  assert.equal(r.retained,1);
  await assert.rejects(compare(rows, async () => { throw Error('failed'); }));
});
