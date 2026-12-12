'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tool = require.resolve('../../tools/exp-recall-quality');
const { inventory, score } = require(tool);

const log = (extra = {}) => ({ op: 'recall', query: 'Private   Question', project_slug: 'a',
  sourceSession: 'hiddenSession', surfacedIds: [], count: 0, ...extra });
const lines = rows => rows.map(row => JSON.stringify(row));
const point = (id, extra = {}) => ({ id, collection: 'A', scope: 'same', ...extra });
const example = (caseId, rank, extra = {}) => ({
  caseId, mode: 'active', project: 'a', strict: false, label: 'answerable',
  expected: [point('target')], results: Array.from({ length: rank }, (_, i) =>
    point(i + 1 === rank ? 'target' : String(i))), ...extra
});
const ratio = (n, d) => ({ numerator: n, denominator: d, rate: d ? n / d : null });

test('inventory separates malformed lines, probes, duplicates and context gaps', () => {
  const data = inventory(['{', ...lines([null, { op: 'hook' }, log({ count: 1 }),
    log({ query: '   ' }), log(), log({ sourceSession: 'b', query: 'private question' }),
    log({ project_slug: 'b' }), log({ query: 'x'.repeat(200), project_slug: null,
      sourceSession: null, count: 1, surfacedIds: ['x'] }), log({ probe: true })])]);
  assert.deepEqual(data, { malformed: 3, other: 1, blankQueries: 1, probes: 1,
    events: 4, legacy: 4, skipped: 0, unavailable: 0, completedEmpty: ratio(0, 0),
    empty: ratio(3, 4), distinctQueries: 2, distinctProjectQueries: 3,
    possiblyTruncated: 1, missingProject: 1, missingSession: 1 });
  assert.deepEqual(inventory([]).empty, ratio(0, 0));
});

test('hand-graded ranks 3, 4, 6 and empty, no-answer and unknown have distinct denominators', () => {
  const rows = [3, 4, 6, 0].map(k => example(String(k), k));
  rows.push(example('x', 1, { label: 'unknown', expected: [] }),
    example('n', 1, { label: 'unanswerable', expected: [] }), example('p', 1, { mode: 'passive' }));
  const report = score(lines(rows));
  assert.deepEqual(report.active.hit3, ratio(1, 4));
  assert.deepEqual(report.active.hit5, ratio(2, 4));
  assert.deepEqual(report.active.falseEmpty, ratio(1, 4));
  assert.deepEqual(report.active.returnedWithoutAnswer, ratio(1, 1));
  assert.equal(report.active.unknown, 1);
  assert.deepEqual(report.passive.hit3, ratio(1, 1));
  assert.deepEqual(report.deep.hit5, ratio(0, 0));
});

test('only exact collection + id pairs count, duplicates consume visible rank slots', () => {
  const a = point('target', { collection: 'B' });
  const r = score(lines([example('id', 5, { results: [a, a, point('tar'), a, point('target')] }),
    example('ambiguous', 1, { results: [{ id: 'target' }] })])).active;
  assert.deepEqual(r.hit3, ratio(0, 2));
  assert.deepEqual(r.hit5, ratio(1, 2));
  assert.equal(r.unresolvedIds, 1);
  assert.equal(r.duplicates, 2);
});

test('strict checks every slot, top 5 excludes missing scope and allows broad globals', () => {
  const globalPoint = point('g', { scope: 'global' });
  const r = score(lines([example('wide', 0, { results: [globalPoint, point('f', { scope: 'foreign' })] }),
    example('s', 0, { strict: true, results: [globalPoint, point('2'), point('3'),
      { id: '4', collection: 'A' }, point('5'), point('6', { scope: 'foreign' })] }),
    example('missing', 0, { project: null, strict: null, results: [{ id: '7' }] })])).active;
  assert.deepEqual(r.wrongProject5, ratio(2, 6));
  assert.equal(r.unknownScope5, 2);
  assert.equal(r.strictViolations, 2);
  assert.equal(r.strictUnverified, 1);
});

test('score rejects corrupted labels, duplicate cases, bad flags and malformed rows', () => {
  const a = example('a', 1);
  for (const bad of [{ expected: [] }, { label: 'unknown' }, { strict: 'false' }, { mode: '__proto__' },
    { results: null }, { expected: [{ id: 'x' }] }, { project: null, strict: true }]) {
    assert.throws(() => score(lines([{ ...a, ...bad }])));
  }
  assert.throws(() => score(lines([a, a])));
  assert.throws(() => score(['{']));
});

test('CLI is deterministic, offline and read-only on explicit files, including failures', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'privateDirectory')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'guard.cjs'), `
    const fail = () => process.exit(99);
    global.fetch = require('node:net').Socket.prototype.connect = fail;
    require('node:dgram').createSocket = require('node:tls').connect = fail;
  `);
  const run = (...args) => spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + tool,
    '--allow-fs-read=' + dir, '--require', './guard.cjs', tool, ...args],
  { cwd: dir, encoding: 'utf8', env: { HOME: dir } });
  fs.writeFileSync(path.join(dir, 'one'), JSON.stringify(log()) + '\n');
  fs.writeFileSync(path.join(dir, 'two'), JSON.stringify(log({ query: 'another question' })));
  fs.writeFileSync(path.join(dir, 'score'), JSON.stringify(example('privateCase', 1)));
  fs.writeFileSync(path.join(dir, 'bad'), '{"privateHeader":"privateValue"');
  for (const args of [['inventory', 'one', 'two'], ['score', 'score']]) {
    const a = run(...args), b = run(...args);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(a.stdout, b.stdout);
    assert.doesNotMatch(a.stdout + a.stderr, /private|question|hiddenSession|target/i);
    const report = JSON.parse(a.stdout);
    if (args[0] === 'score') assert.equal(report.active.hit3.rate, 1);
    else assert.equal(report.events, 2);
  }
  for (const args of [[], ['score', 'bad'], ['inventory', 'one', 'one'], ['inventory', dir],
    ['score', 'privateFile'], ['--apply', 'one'], ['inventory', 'https://private.invalid']]) {
    const r = run(...args);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^Invalid input/);
    assert.doesNotMatch(r.stderr, /private|hiddenSession/i);
  }
});

test('inventory separates unavailable, skipped and legacy from completed empty searches', () => {
  const r = inventory(lines([log(), log({ recallStatus: 'unavailable' }), log({ recallStatus: 'skipped' }),
    log({ recallStatus: 'completed' }), log({ recallStatus: 'other' })]));
  assert.equal(r.unavailable, 1);
  assert.equal(r.skipped, 1);
  assert.equal(r.malformed, 1);
  assert.equal(r.legacy, 1);
  assert.equal(r.events, 4);
  assert.deepEqual(r.empty, ratio(4, 4));
  assert.deepEqual(r.completedEmpty, ratio(1, 1));
});

const { review } = require(tool);
const ts = '2026-12-12T12:00:00.000Z';
const label = { ts, project: 'a', strict: true, label: 'answerable', expected: [point('target')] };
const observed = log({ ts, recallStatus: 'completed', strictProject: true, count: 4,
  surfacedIds: ['target','a','b','c'], displayedPrimary: ['a','b','c','target'].map(id => ({id, collection:'A'})) });

test('review uses rendered ranks and independent scopes, never API order or manually supplied results', () => {
  const r = review(lines([{ ...label, results: [], scopes: [point('a', { scope: 'foreign' })] }]),
    lines([{ op: 'hook', ts }, observed]));
  assert.equal(r.hit3.rate, 0);
  assert.equal(r.hit5.rate, 1);
  assert.equal(r.strictViolations, 1);
  assert.equal(r.unknownScope5, 3);
  assert.equal(inventory(lines([log({ sourceSession: 'ee-smoke-quality-1' })])).probes, 1);
});

test('review rejects ambiguous, missing, old, inconsistent, failed and probe joins', () => {
  for (const bad of [[], [observed,observed], [log({ts})], ...[
    { sourceSession: 'ee-smoke-1' }, { project_slug: 'b' }, { strictProject: false }, { probe:true },
    { displayedPrimary: [] }, { surfacedIds: ['a','a','a','a'] }, { recallStatus: 'unavailable' }
  ].map(change => [{ ...observed, ...change }])]) {
    assert.throws(() => review(lines([label]), lines(bad)));
  }
  assert.throws(() => review(lines([label,label]), lines([observed])));
});

const paired = { ...observed, confidenceShadow: { version: 1, count: 1, top5: [point('target')] } };
test('paired review separates a gain at 3 from a loss at 5 and ignores unlabeled relevance', () => {
  const t2 = '2026-12-12T12:00:01Z', t3 = '2026-12-12T12:00:02Z';
  const pairs = [paired, { ...paired, ts: t2, confidenceShadow: { version: 1, count: 0, top5: [] } },
    { ...paired, ts: t3 }];
  const labels = [label, { ...label, ts: t2 }, { ...label, ts: t3, label: 'unknown', expected: [] }];
  const r = review(lines(labels), lines(pairs), true);
  assert.deepEqual(r.control.hit3, ratio(0, 2));
  assert.deepEqual(r.shadow.hit3, ratio(1, 2));
  assert.deepEqual(r.control.hit5, ratio(2, 2));
  assert.deepEqual(r.shadow.hit5, ratio(1, 2));
  assert.deepEqual(r.hit3Changes, { gained: 1, lost: 0 });
  assert.deepEqual(r.hit5Changes, { gained: 0, lost: 1 });
  assert.deepEqual(inventory(lines([...pairs, { ...paired, probe: true }])).shadow,
    { paired: 3, changedTop5: 3, gainedNonempty: 0, lostNonempty: 1, malformed: 0 });
});
test('paired comparison rejects faulty joins and unsupported shadow schema', () => {
  for (const shadow of [null, {}, {version: 2, count:0, top5:[]}, {version:1,count:9,top5:[]},
    {version:1,count:1,top5:[{id:'x'}]}]) {
    const rows = lines([{ ...observed, confidenceShadow: shadow }]);
    assert.throws(() => review(lines([label]),rows,true));
    assert.equal(inventory(rows).shadow.malformed,1);
  }
});
test('CLI compare returns aggregate figures only', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-paired-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'labels'),JSON.stringify(label));
  fs.writeFileSync(path.join(dir,'activity'),JSON.stringify(paired));
  const r = spawnSync(process.execPath,[tool,'compare','labels','activity'],{cwd:dir,encoding:'utf8'});
  assert.equal(r.status,0);
  assert.doesNotMatch(r.stdout+r.stderr,/target|hiddenSession|private/i);
  assert.equal(JSON.parse(r.stdout).shadow.hit3.numerator,1);
});

test('paired V1 serving preserves comparison direction and review grades the visible list', () => {
  const live = { ...observed, displayedPrimary: paired.confidenceShadow.top5, count:1, surfacedIds:['target'],
    confidenceServed: 'v1', confidenceBaseline: {version:1,count:4,top5:observed.displayedPrimary} };
  assert.equal(review(lines([label]),lines([live])).hit3.rate, 1);
  assert.deepEqual(review(lines([label]),lines([live]),true), review(lines([label]),lines([paired]),true));
  assert.equal(inventory(lines([live])).shadow.changedTop5, 1);
  assert.throws(() => review(lines([label]), lines([{...live,confidenceShadow:paired.confidenceShadow}]), true));
});
