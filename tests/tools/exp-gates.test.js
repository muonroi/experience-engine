#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  computeDedupAndHygiene,
  computeInterceptionPrecision,
  computeOrganicExtractionStats,
  computePrincipleQualityStats,
  computeNovelProofStats,
  computeRecurrenceReduction,
  computeCostStability,
} = require('../../tools/exp-gates.js');

function pointFrom(data) {
  return { payload: { json: JSON.stringify(data) } };
}

test('computeDedupAndHygiene counts exact duplicates and placeholder extractor entries separately', () => {
  const stats = computeDedupAndHygiene([
    pointFrom({ trigger: 'when this fires', solution: 'Use the right command' }),
    pointFrom({ trigger: 'when serverBaseUrl is missing', solution: 'Set serverBaseUrl in config' }),
    pointFrom({ trigger: 'when serverBaseUrl is missing', solution: 'Set serverBaseUrl in config' }),
    pointFrom({ trigger: 'when tests fail after auth rollout', solution: 'Update test fixtures and rerun the focused suite' }),
  ]);

  assert.equal(stats.duplicateCount, 1);
  assert.equal(stats.lowQualityCount, 1);
});

test('computeInterceptionPrecision measures surfaced-hint precision rather than raw intercept coverage', () => {
  const now = new Date('2026-04-14T06:00:00Z').getTime();
  const activity = [
    { ts: '2026-04-14T05:00:00Z', op: 'intercept', stage: 'budget_capped', result: null },
    { ts: '2026-04-14T05:01:00Z', op: 'intercept', stage: 'search_done', result: 'suggestion' },
    { ts: '2026-04-14T05:02:00Z', op: 'intercept', stage: 'search_done', result: 'suggestion' },
    { ts: '2026-04-14T05:02:30Z', op: 'implicit-touch', reason: 'project_match' },
    { ts: '2026-04-14T05:03:00Z', op: 'judge-feedback', verdict: 'FOLLOWED' },
    { ts: '2026-04-14T05:04:00Z', op: 'judge-feedback', verdict: 'IRRELEVANT' },
    { ts: '2026-04-14T05:05:00Z', op: 'implicit-unused', reason: 'wrong_task' },
  ];

  const stats = computeInterceptionPrecision(activity, now);
  assert.equal(stats.interceptEvents.length, 3);
  assert.equal(stats.surfacedSuggestions.length, 2);
  assert.equal(stats.classified, 4);
  assert.equal(stats.relevant, 2);
  assert.equal(stats.irrelevant, 2);
  assert.equal(stats.precision, 50);
});

test('computeOrganicExtractionStats counts only quality organic session-extractor entries', () => {
  const stats = computeOrganicExtractionStats([
    pointFrom({ createdFrom: 'bulk-seed', trigger: 'bulk', solution: 'seeded' }),
    pointFrom({ createdFrom: 'session-extractor', trigger: 'when sed command fails due to missing file', solution: 'check file existence before inspection' }),
    pointFrom({ createdFrom: 'session-extractor', trigger: 'execution of commands', solution: 'review the incomplete command and ensure it is correctly formatted and complete' }),
  ], (data) => ({ ok: !/^execution of commands$/i.test(data.trigger) }));

  assert.equal(stats.totalOrganic, 2);
  assert.equal(stats.qualityOrganic, 1);
});

test('computePrincipleQualityStats counts abstraction-ready principle payloads', () => {
  const stats = computePrincipleQualityStats([
    pointFrom({ principle: 'When x do y because z', failureMode: 'rerun loop hides root cause', judgment: 'inspect and change state before rerunning', conditions: ['rerun', 'failure'] }),
    pointFrom({ principle: 'Incomplete principle', failureMode: 'test fixture drift' }),
  ]);

  assert.equal(stats.total, 2);
  assert.equal(stats.withFailureMode, 2);
  assert.equal(stats.withJudgment, 1);
  assert.equal(stats.withConditions, 1);
  assert.equal(stats.qualityReady, 1);
});

function proof(overrides = {}) {
  return pointFrom({ principle: 'P', novelCaseEvidence: { suitesV1: [
    { name: 'family', tested: 3, matched: 2, controls: 4, falseAlerts: 0, maxFpr: 0, ...overrides },
  ] } });
}

test('novel proof includes fully missed suites and excludes legacy touches', () => {
  const stats = computeNovelProofStats([
    proof(), proof({ tested: 9, matched: 0 }),
    pointFrom({ hitCount: 4 }),
  ]);
  assert.equal(stats.principlesWithNovelHit, 1);
  assert.equal(stats.holdoutMatched, 2);
  assert.equal(stats.holdoutTested, 12);
  assert.equal(stats.legacyNovelHits, 1);
  assert.equal(stats.holdoutMatchRate, 17);
  assert.equal(stats.pass, true);
});

test('historical counters, reused projects and uncontrolled hits cannot pass', () => {
  const stats = computeNovelProofStats([
    pointFrom({ hitCount: 5, novelCaseEvidence: { holdoutMatchedCount: 0, holdoutTestedCount: 9 } }),
    pointFrom({ confirmedProjects: ['a','b'], novelCaseEvidence: { holdoutMatchedCount: 2, holdoutTestedCount: 2 } }),
    proof({ matched: 0 }), proof({ controls: 0 }), proof({ falseAlerts: 1 }),
    proof({ matched: 4 }), proof({ controls: -1 }), proof({ maxFpr: null }),
  ]);
  assert.equal(stats.pass, false);
  assert.equal(stats.legacyTested, 11);
  assert.equal(stats.principlesWithNovelHit, 0);
});

test('computeRecurrenceReduction compares recent mistakes against the prior week by project and type', () => {
  const now = new Date('2026-04-14T06:00:00Z').getTime();
  const activity = [
    { ts: '2026-04-03T10:00:00Z', op: 'mistake-seen', type: 'test_fail_fix', project: '/repo/a.ts', count: 4 },
    { ts: '2026-04-05T10:00:00Z', op: 'mistake-seen', type: 'user_correction', project: '/repo/a.ts', count: 2 },
    { ts: '2026-04-10T10:00:00Z', op: 'mistake-seen', type: 'test_fail_fix', project: '/repo/a.ts', count: 2 },
    { ts: '2026-04-11T10:00:00Z', op: 'mistake-seen', type: 'user_correction', project: '/repo/a.ts', count: 1 },
  ];

  const stats = computeRecurrenceReduction(activity, now);
  assert.equal(stats.sufficient, true);
  assert.equal(stats.baselineTotal, 6);
  assert.equal(stats.recentTotal, 3);
  assert.equal(stats.reductionPct, 50);
  assert.equal(stats.pass, true);
});

test('computeCostStability compares average daily cost units across active-day windows', () => {
  const now = new Date('2026-04-14T06:00:00Z').getTime();
  const activity = [
    { ts: '2026-04-02T10:00:00Z', op: 'cost-call', kind: 'embed', units: 100 },
    { ts: '2026-04-03T10:00:00Z', op: 'cost-call', kind: 'brain', units: 100 },
    { ts: '2026-04-05T10:00:00Z', op: 'cost-call', kind: 'judge', units: 100 },
    { ts: '2026-04-09T10:00:00Z', op: 'cost-call', kind: 'embed', units: 90 },
    { ts: '2026-04-10T10:00:00Z', op: 'cost-call', kind: 'brain', units: 100 },
    { ts: '2026-04-12T10:00:00Z', op: 'cost-call', kind: 'extract', units: 100 },
  ];

  const stats = computeCostStability(activity, now);
  assert.equal(stats.sufficient, true);
  assert.equal(stats.baselineAvg, 100);
  assert.equal(stats.recentAvg, 97);
  assert.equal(stats.deltaPct, -3);
  assert.equal(stats.pass, true);
});
