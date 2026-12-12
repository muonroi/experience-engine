#!/usr/bin/env node
'use strict';

/**
 * node tools/exp-recall-quality.js inventory activity.jsonl.1 activity.jsonl
 * node tools/exp-recall-quality.js score reviewed.jsonl
 * node tools/exp-recall-quality.js review labels.jsonl activity.jsonl.1 activity.jsonl
 * node tools/exp-recall-quality.js compare labels.jsonl activity.jsonl.1 activity.jsonl
 *
 * Inventory consumes buildRecallEvent rows. Marked probes and ee-smoke- sessions are excluded
 * as probes. Don't infer natural traffic from the remaining rows.
 * Score consumes independently reviewed cases, one per line:
 * {"caseId":"1","mode":"active","strict":false,"project":"repo","label":"answerable",
 *  "expected":[{"collection":"c","id":"1"}],"results":[{"collection":"c","id":"1","scope":"same"}]}
 * Modes: active, passive, deep. Use null for unknown strict/project. Unanswerable
 * and unknown cases require expected:[] and labels "unanswerable" and "unknown".
 * Scope is a reviewed relation (same, foreign, global, unknown), never guessed
 * from missing tags. Keep results in displayed order including duplicates.
 * Use separate files for development and holdout. Never logs source content.
 */
const fs = require('node:fs');
const modes = ['active', 'passive', 'deep'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const isProbe = row => row.probe === true || String(row.sourceSession || '').startsWith('ee-smoke-');
const ratio = (numerator, denominator) => ({
  numerator, denominator, rate: denominator ? numerator / denominator : null
});

function pairedLists(row) {
  const serving = row.confidenceServed === 'v1';
  requireValid(serving ? row.confidenceShadow === undefined :
    row.confidenceServed === undefined && row.confidenceBaseline === undefined);
  const trial = serving ? row.confidenceBaseline : row.confidenceShadow;
  requireValid(row.recallStatus === 'completed' && text(row.project_slug) &&
    typeof row.strictProject === 'boolean' && trial?.version === 1 &&
    Number.isSafeInteger(trial.count) && trial.count >= 0 && Array.isArray(trial.top5) &&
    trial.top5.length === Math.min(5, trial.count) && trial.top5.every(key) &&
    Array.isArray(row.displayedPrimary) && row.displayedPrimary.length === row.count &&
    row.displayedPrimary.every(key));
  const observed = row.displayedPrimary.map(p => p.id).sort();
  requireValid([...row.surfacedIds].sort().every((id, i) => id === observed[i]));
  const visible = row.displayedPrimary.slice(0, 5);
  return serving ? [trial.top5, visible] : [visible, trial.top5];
}

function inventory(lines) {
  const queries = new Set(), byProject = new Set();
  const report = { malformed: 0, other: 0, blankQueries: 0, probes: 0, events: 0,
    possiblyTruncated: 0, missingProject: 0, missingSession: 0 };
  let empty = 0, completed = 0, completedEmpty = 0;
  report.legacy = report.unavailable = report.skipped = 0;
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { report.malformed++; continue; }
    if (!text(row?.op)) { report.malformed++; continue; }
    if (row.op !== 'recall') { report.other++; continue; }
    if (typeof row.query !== 'string' || !Array.isArray(row.surfacedIds) ||
        row.count !== row.surfacedIds.length || !row.surfacedIds.every(text) ||
        (row.probe !== undefined && typeof row.probe !== 'boolean') ||
        ![undefined, 'completed', 'skipped', 'unavailable'].includes(row.recallStatus)) {
      report.malformed++;
      continue;
    }
    if (!text(row.query)) { report.blankQueries++; continue; }
    if (isProbe(row)) { report.probes++; continue; }
    if (row.confidenceShadow !== undefined || row.confidenceBaseline !== undefined || row.confidenceServed !== undefined) {
      const stats = report.shadow ??= { paired: 0, changedTop5: 0, gainedNonempty: 0, lostNonempty: 0, malformed: 0 };
      try {
        const [control, trial] = pairedLists(row).map(list => list.map(key));
        stats.paired++;
        if (control.length !== trial.length || trial.some((k, i) => k !== control[i])) stats.changedTop5++;
        if (!control.length && trial.length) stats.gainedNonempty++;
        if (control.length && !trial.length) stats.lostNonempty++;
      } catch { stats.malformed++; }
    }
    const query = row.query.trim().toLowerCase().replace(/\s+/g, ' ');
    const project = text(row.project_slug) ? row.project_slug.trim() : null;
    queries.add(query);
    byProject.add(JSON.stringify([project, query]));
    report.events++;
    if (row.recallStatus === 'completed') {
      completed++;
      if (!row.count) completedEmpty++;
    } else {
      report[row.recallStatus ?? 'legacy']++;
    }
    if (!row.count) empty++;
    if (!project) report.missingProject++;
    if (!text(row.sourceSession)) report.missingSession++;
    if (row.query.length >= 200) report.possiblyTruncated++;
  }
  return { ...report, distinctQueries: queries.size, distinctProjectQueries: byProject.size,
    empty: ratio(empty, report.events), completedEmpty: ratio(completedEmpty, completed) };
}

function requireValid(condition) {
  if (!condition) throw new Error('Invalid review data');
}

function key(point) {
  requireValid(text(point?.id) && (point.collection == null || text(point.collection)));
  return point.collection ? JSON.stringify([point.collection, point.id]) : null;
}

function scoreMode(rows) {
  let answerable = 0, noAnswer = 0, hit3 = 0, hit5 = 0, empty = 0, returned = 0;
  let wrong = 0, known = 0, unknownScope5 = 0, strictViolations = 0, strictUnverified = 0;
  let duplicates = 0, unresolvedIds = 0;
  for (const row of rows) {
    const { expected, results, strict, project, label } = row;
    requireValid([true, false, null].includes(strict) && (text(project) || (project === null && !strict)));
    requireValid(Array.isArray(results) && Array.isArray(expected) &&
      ['answerable', 'unanswerable', 'unknown'].includes(label) &&
      (label === 'answerable') === (expected.length > 0));
    const targets = new Set(expected.map(key));
    requireValid(!targets.has(null));
    const seen = new Set();
    let rank = Infinity;
    for (const [index, point] of results.entries()) {
      const id = key(point);
      if (!id) unresolvedIds++;
      else {
        if (seen.has(id)) duplicates++;
        seen.add(id);
        if (targets.has(id)) rank = Math.min(rank, index + 1);
      }
      const scope = point.scope ?? 'unknown';
      requireValid(['same', 'foreign', 'global', 'unknown'].includes(scope));
      const unverified = scope === 'unknown' || (scope === 'global' ? strict === null : !project);
      const violation = scope === 'foreign' || (scope === 'global' && strict === true);
      if (strict && unverified) strictUnverified++;
      if (strict && violation) strictViolations++;
      if (index >= 5) continue;
      if (unverified) unknownScope5++;
      else {
        known++;
        if (violation) wrong++;
      }
    }
    if (label === 'answerable') {
      answerable++;
      if (rank <= 3) hit3++;
      if (rank <= 5) hit5++;
      if (!results.length) empty++;
    } else if (label === 'unanswerable') {
      noAnswer++;
      if (results.length) returned++;
    }
  }
  return { cases: rows.length, answerable, unanswerable: noAnswer, unknown: rows.length - answerable - noAnswer,
    hit3: ratio(hit3, answerable), hit5: ratio(hit5, answerable), falseEmpty: ratio(empty, answerable),
    returnedWithoutAnswer: ratio(returned, noAnswer), wrongProject5: ratio(wrong, known),
    unknownScope5, strictViolations, strictUnverified, duplicates, unresolvedIds };
}

function score(lines) {
  const cases = new Set();
  const groups = new Map(modes.map(mode => [mode, []]));
  for (const line of lines) {
    const row = JSON.parse(line);
    requireValid(text(row?.caseId) && !cases.has(row.caseId) && groups.has(row.mode));
    cases.add(row.caseId);
    groups.get(row.mode).push(row);
  }
  return Object.fromEntries(modes.map(mode => [mode, scoreMode(groups.get(mode))]));
}

// A missing or ambiguous join invalidates the run, never silently reduces
// the denominator. The labeler cannot supply or reorder the observed list.
function review(labelLines, activityLines, compare = false) {
  const labels = new Map(), cases = [], trials = [];
  for (const line of labelLines) {
    const label = JSON.parse(line);
    requireValid(text(label.ts) && Number.isFinite(Date.parse(label.ts)) && !labels.has(label.ts));
    labels.set(label.ts, label);
  }
  requireValid(labels.size > 0);
  for (const line of activityLines) {
    const row = JSON.parse(line);
    if (row?.op !== 'recall' || !labels.has(row.ts)) continue;
    const label = labels.get(row.ts);
    requireValid(label !== null);
    requireValid(row.recallStatus === 'completed' && inventory([line]).events === 1 &&
      row.project_slug === label.project && typeof row.strictProject === 'boolean' &&
      row.strictProject === label.strict && Array.isArray(row.displayedPrimary));
    const scopes = new Map();
    for (const point of label.scopes ?? []) {
      const k = key(point);
      requireValid(k && !scopes.has(k));
      scopes.set(k, point.scope);
    }
    const reviewedPoint = point => {
      const k = key(point);
      requireValid(k);
      return { id: point.id, collection: point.collection, scope: scopes.get(k) };
    };
    const results = row.displayedPrimary.map(reviewedPoint);
    const observed = results.map(p => p.id).sort();
    requireValid(observed.length === row.count && row.surfacedIds.sort().every((id, i) => id === observed[i]));
    const graded = { caseId: row.ts, mode: 'active', project: label.project, strict: label.strict,
      label: label.label, expected: label.expected };
    if (compare) {
      const [control, v1] = pairedLists(row);
      cases.push({ ...graded, results: control.map(reviewedPoint) });
      trials.push({ ...graded, results: v1.map(reviewedPoint) });
    } else cases.push({ ...graded, results });
    labels.set(row.ts, null);
  }
  requireValid(cases.length === labels.size);
  const control = scoreMode(cases);
  if (!compare) return control;
  const shadow = scoreMode(trials);
  function changes(k) {
    let gained = 0, lost = 0;
    for (const [i, item] of cases.entries()) {
      if (item.label !== 'answerable') continue;
      const targets = new Set(item.expected.map(key));
      const hit = r => r.results.slice(0, k).some(p => targets.has(key(p)));
      const before = hit(item), after = hit(trials[i]);
      if (after && !before) gained++;
      if (before && !after) lost++;
    }
    return { gained, lost };
  }
  return { control, shadow, hit3Changes: changes(3), hit5Changes: changes(5) };
}

function* readLines(files) {
  const paths = new Set();
  for (const file of files) {
    const stat = fs.statSync(file);
    const identity = stat.dev + ':' + stat.ino;
    requireValid(stat.isFile() && !paths.has(identity));
    paths.add(identity);
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (line.trim()) yield line;
    }
  }
}

if (require.main === module) {
  const [mode, ...files] = process.argv.slice(2);
  try {
    requireValid(files.length && ['inventory', 'score', 'review', 'compare'].includes(mode));
    const report = ['compare', 'review'].includes(mode)
      ? review(readLines(files.slice(0, 1)), readLines(files.slice(1)), mode === 'compare')
      : (mode === 'inventory' ? inventory : score)(readLines(files));
    process.stdout.write(JSON.stringify(report) + '\n');
  } catch {
    process.stderr.write('Invalid input. Use inventory, score, review or compare followed by distinct local JSONL files.\n');
    process.exitCode = 1;
  }
}
module.exports = { inventory, score, review, isProbe };
