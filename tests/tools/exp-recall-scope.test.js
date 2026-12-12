'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scopeAudit } = require('../../tools/exp-recall-scope');
const point = (id, fields = {}, flat = 'repo') => ({ id, collection: 'A',
  payload: { scope_project_slug: flat, json: JSON.stringify({ createdAt: '2020-01-01', ...fields }) } });
const event = (...surfacedIds) => ({ ts: '2026-01-01', project_slug: 'Repo', surfacedIds });
test('coverage distinguishes mismatched, unscoped, ambiguous, future and absent results', () => {
  const catalog = [point('a'), point('b', {}, 'other'), point('c', {}, null),
    point('d', { _projectSlug: 'other' }), point('e', { createdAt: '2027-01-01' }),
    point('f'), point('f'), point('g', { createdAt: null })];
  const r = scopeAudit([event('c', 'b', 'd', 'f', 'e', 'a'), event('g', 'missing'), event(),
    { ...event('a'), project_slug: null }], catalog);
  assert.deepEqual(r, { tagged: 3, untagged: 1, emptyTagged: 1, sameAnywhere: 1, sameTop5: 0,
    top5: { same: 0, different: 1, unknown: 6 } });
});
test('only complete IDs and consistent identities count, skip marked probes', () => {
  const r = scopeAudit([event('123', '1234'), { ...event(), probe: true }],
    [point('1234', { scope: { project_slug: ' REPO ' } }, null)]);
  assert.deepEqual(r.top5, { same: 1, different: 0, unknown: 1 });
  assert.equal(r.sameTop5, 1);
  assert.equal(r.tagged, 1);
});
test('new events use displayed collection keys and order, not legacy ID order', () => {
  const a = point('a'), b = { ...point('a', {}, 'other'), collection: 'B' };
  const row = { ...event('a'), displayedPrimary: [{ id: 'a', collection: 'B' }] };
  const r = scopeAudit([row, { ...row, sourceSession: 'ee-smoke-quality-1' }], [a,b]);
  assert.equal(r.tagged,1);
  assert.equal(r.top5.different,1);
});
