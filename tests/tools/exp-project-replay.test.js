'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compare, evaluate } = require('../../.experience/src/project-shadow');
const { createFilter, matchesProject } = require('../../.experience/src/project-scope');
const { reconstruct, summarize } = require('../../tools/exp-project-replay');

const tag = 'project-lab';
function point(id, fields = {}) {
  return { id, payload: { scope_project_slug: tag, json: JSON.stringify({
    scope: { project_slug: tag, ...fields }, solution: 'private material', confidence: 0.9,
  }) } };
}
const example = { trigger: 'cache lookup', solution: 'invalidate cache', validated: 0,
  cosine: 0.8, effective: 0.7, above: true };

test('attention handles empty pools, masks, ties and a contribution from V', () => {
  assert.equal(compare('test', []).qkv, -1);
  const tied = compare('cache lookup', [example, example]);
  assert.deepEqual(tied, { n: 2, base: 0, qk: 0, qkv: 0, preFloor: 0 });
  const higher = { ...example, validated: 3 };
  const changed = compare('cache lookup', [example, higher]);
  assert.equal(changed.qk, 0);
  assert.equal(changed.qkv, 1);
  assert.equal(compare('cache lookup', [example, { ...higher, above: false }]).qkv, 0);
  const masked = compare('test', [{ ...example, above: false }]);
  assert.equal(masked.qkv, -1);
  assert.equal(masked.preFloor, 0);
  assert.throws(() => compare('test', [{ ...example, cosine: NaN }]), /Invalid/);
  assert.doesNotMatch(JSON.stringify(changed), /cache|invalidate/);
});

test('missing language variant cannot remove explicit constraints or invent context', () => {
  const items = [point(1), point(2, { lang: 'python' }), point(3, { lang_exclude: ['javascript'] }),
    point(4, { project_exclude: [tag] }), point(5, { framework: 'spring' }),
    point(6, { lang: 'js' }), point(7, { project_slug: 'foreign' })];
  const meta = { lang: 'JavaScript', project_slug: tag, framework: 'express' };
  const filter = createFilter(meta, '');
  const group = 'experience-selfqa';
  assert.deepEqual(filter(items, group).map(p => p.id), [6]);
  const trace = { losses: {}, allowMissing: true };
  assert.deepEqual(filter(items, group, trace).map(p => p.id), [1, 6]);
  assert.deepEqual(trace.losses, { language: 1, excludedLanguage: 1, excludedProject: 1, framework: 1, project: 1 });
  const missing = { losses: {}, allowMissing: true };
  assert.deepEqual(createFilter({ project_slug: tag }, '')(items, group, missing), []);
  assert.equal(missing.losses.missingContext, 7);
  assert.equal(matchesProject(items[6], tag), false);
  assert.equal(matchesProject({ id: 'p', payload: { scope_project_slug: tag, json: 'bad' } }, tag), false);
});

test('partial scope reconstruction rejects mismatched counts and oversized pools', async () => {
  const row = { project_slug: tag, project: '', lang: 'javascript', runtime: 'codex', sourceSession: 'sample',
    shadow: { status: 'ok', depths: [{ k: 32, retrieved: 2, eligible: 0 }] } };
  let loads = 0;
  const summary = await reconstruct([row, row, { ...row, shadow: { status: 'timeout' } },
    { ...row, shadow: { status: 'ok', depths: [{ k: 32, retrieved: 3 }] } }], async () => {
    loads++;
    return [[point(1), point(2, { lang: 'javascript' })], []];
  });
  assert.equal(loads, 1);
  assert.equal(summary.countDrift, 1);
  assert.equal(summary.unavailable, 1);
  assert.equal(summary.appearances, 4);
  assert.equal(summary.altKept, 4);
  assert.equal(summary.scopeKept, 2);
  assert.equal(summary.actualEligible, 0);
  assert.equal((await reconstruct([row], async () => null)).tooWide, 1);
  assert.doesNotMatch(JSON.stringify(summary), /project-lab|private material/);
});

test('aggregate rejects broken conservation and counts failed probes separately', () => {
  const empty = evaluate({ k: 32, tiers: [[], []], rank: () => ({ r1: [], r2: [] }),
    diagnostics: true, rejected: 1, primary: new Set() });
  const frame = { shadow: { status: 'ok', depths: [empty], rankMs: 3, searchMs: 10 } };
  const data = summarize([frame, { shadow: { status: 'timeout' } }]);
  assert.equal(data.byDepth[32].noHint, 1);
  assert.equal(data.statuses.timeout, 1);
  assert.equal(data.p95.rankMs, 3);
  empty.retrieved++;
  assert.throws(() => summarize([frame]), /Bad gate totals/);
});
