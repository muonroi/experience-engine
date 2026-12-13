#!/usr/bin/env node
'use strict';

// Run on the brain. No tool input execution, embeddings, writes, raw output or
// FileStore fallback. Reconstruct only unordered project pools and scope.
// Aggregate first-loss counters for the live probes separately.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const scope = require('../.experience/src/project-scope');
const utils = require('../.experience/src/utils');
const { callScope } = require('../.experience/src/tool-outcome');
const { getExpUser } = require('../.experience/src/config');
const { buildQdrantUserFilter } = require('../.experience/src/qdrant');
const tiers = ['experience-behavioral', 'experience-selfqa'];

function increment(counts, key, n = 1) { counts[key] = (counts[key] || 0) + n; }
function add(counts, delta) {
  for (const [key, n] of Object.entries(delta)) increment(counts, key, n);
}

async function samples(live, limit) {
  const user = callScope(getExpUser());
  const unique = new Map();
  for (const name of ['activity.jsonl.1', 'activity.jsonl']) {
    const file = path.join(require('node:os').homedir(), '.experience', name);
    if (!fs.existsSync(file)) continue;
    const input = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const line of input) {
      if (!line.includes('"projectShadow"')) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (!r?.projectShadow || r.callScope !== user || r.stage !== 'search_done' ||
          !r.preToolSample?.counts || r.hookEvent !== 'PreToolUse' || !r.toolUseId ||
          !r.inputHash || !r.sourceSession || r.probe || String(r.sourceSession).startsWith('ee-smoke-') ||
          !utils.isCanonicalProjectSlug(r.project_slug) || ['all','any','unknown','*'].includes(r.project_slug.toLowerCase()) ||
          (r.projectShadow.diagnostics === 1) !== live) continue;
      const key = JSON.stringify([r.sourceSession, r.toolUseId, r.inputHash, r.tool]);
      // Only the path, framework and language are needed. Drop the query.
      unique.set(key, { sourceSession: r.sourceSession, runtime: r.runtime, lang: r.lang, framework: r.framework,
        project_slug: r.project_slug, project: r.project || '', shadow: r.projectShadow,
        atQueryLimit: r.query?.length === 120 });
      if (!live && unique.size >= limit) return [...unique.values()];
      if (live && unique.size > limit) unique.delete(unique.keys().next().value);
    }
  }
  return [...unique.values()];
}

async function lookup(r) {
  const { QDRANT_BASE, qdrantHeaders } = require('../api/config');
  const project = r.project_slug.trim().toLowerCase();
  const filter = scope.queryFilter(r, r.project);
  const must = [buildQdrantUserFilter(), ...(filter?.must || []),
    { key: 'scope_project_slug', match: { value: project } }];
  const groups = [];
  for (const name of tiers) {
    const response = await fetch(QDRANT_BASE + '/collections/' + name + '/points/scroll', {
      method: 'POST', headers: qdrantHeaders({ 'Content-Type': 'application/json' }),
      signal: AbortSignal.timeout(5000), redirect: 'error',
      body: JSON.stringify({ limit: 33, with_payload: true, with_vector: false, filter: { ...filter, must } }),
    });
    if (!response.ok) throw new Error('Scope lookup unavailable');
    const data = (await response.json()).result;
    if (!Array.isArray(data?.points)) throw new Error('Invalid response');
    // A wider set needs the original embeddings and search order.
    if (data.next_page_offset != null || data.points.length > 32) return null;
    groups.push(data.points.filter(p => scope.matchesProject(p, project)));
  }
  return groups;
}

function scopeRun(r, groups, allowMissing) {
  const trace = { losses: {}, allowMissing };
  const apply = scope.createFilter(r, r.project);
  const kept = groups.reduce((n, points, i) => n + apply(points, tiers[i], trace).length, 0);
  return { kept, losses: trace.losses };
}

async function reconstruct(rows, load = lookup) {
  const cache = new Map();
  const result = { sampled: rows.length, sessions: new Set(rows.map(r => r.sourceSession)).size,
    unavailable: 0, tooWide: 0, countDrift: 0, matched: 0, runtimes: {}, appearances: 0, atQueryLimit: 0,
    scopeKept: 0, losses: {}, altKept: 0, altGainedCalls: 0, actualEligible: 0 };
  for (const r of rows) {
    if (r.shadow.status !== 'ok') { result.unavailable++; continue; }
    const key = JSON.stringify([r.project_slug, scope.queryFilter(r, r.project)]);
    if (!cache.has(key)) {
      if (cache.size >= 100) throw new Error('Too many scope groups');
      cache.set(key, await load(r));
    }
    const groups = cache.get(key);
    if (!groups) { result.tooWide++; continue; }
    const n = groups[0].length + groups[1].length;
    const original = r.shadow.depths.find(d => d.k === 32);
    if (original?.retrieved !== n) { result.countDrift++; continue; }
    const base = scopeRun(r, groups, false), alt = scopeRun(r, groups, true);
    result.matched++;
    const label = ['codex', 'claude-code'].includes(r.runtime) ? r.runtime : 'other';
    increment(result.runtimes, label);
    result.atQueryLimit += Number(!!r.atQueryLimit);
    result.appearances += n;
    result.scopeKept += base.kept;
    add(result.losses, base.losses);
    result.altKept += alt.kept;
    result.altGainedCalls += Number(alt.kept > base.kept);
    result.actualEligible += original.eligible;
  }
  return result;
}

function summarize(rows) {
  const result = { sampled: rows.length, sessions: new Set(rows.map(r => r.sourceSession)).size,
    statuses: {}, byDepth: {}, contexts: {}, alternative: {}, p95: {} };
  const times = { searchMs: [], rankMs: [] };
  for (const { shadow, lang, project } of rows) {
    increment(result.statuses, shadow.status);
    if (shadow.status !== 'ok') continue;
    for (const k of Object.keys(times)) times[k].push(shadow[k]);
    for (const d of shadow.depths) {
      const agg = result.byDepth[d.k] ||= { retrieved: 0, rejectedProject: 0, eligible: 0, aboveFloor: 0,
        noHint: 0, multiple: 0, different: 0, changedByValue: 0, losses: {} };
      const n = Object.values(d.losses).reduce((a, b) => a + b, 0);
      if (n + d.aboveFloor !== d.retrieved || d.qkv.n !== d.eligible) throw new Error('Bad gate totals');
      for (const key of ['retrieved', 'rejectedProject', 'eligible', 'aboveFloor']) agg[key] += d[key];
      add(agg.losses, d.losses);
      agg.noHint += Number(d.qkv.qkv < 0);
      agg.multiple += Number(d.aboveFloor > 1);
      agg.different += Number(d.qkv.qkv !== d.qkv.base);
      agg.changedByValue += Number(d.qkv.qkv !== d.qkv.qk);
      if (d.allowMissing) {
        const bucket = (lang ? 'lang' : 'noLang') + (project ? 'Path' : 'NoPath');
        const context = result.contexts[bucket] ||= { calls: 0, retrieved: 0, losses: {}, eligible: 0 };
        context.calls++;
        context.retrieved += d.retrieved;
        context.eligible += d.eligible;
        add(context.losses, d.losses);
        const { reasons, ...diff } = d.allowMissing;
        add(result.alternative, diff);
        add(result.alternative.losses ||= {}, reasons);
      }
    }
  }
  for (const [k, a] of Object.entries(times)) {
    if (a.length) result.p95[k] = a.sort((x, y) => x - y)[Math.ceil(a.length * 0.95) - 1];
  }
  return result;
}

async function main() {
  const [mode, raw] = process.argv.slice(2);
  const limit = Number(raw || 1000);
  if (!['--live', '--scope'].includes(mode) || !Number.isInteger(limit) || limit < 1 || limit > 10000) {
    throw new Error('Expected --live or --scope and a positive limit');
  }
  const rows = await samples(mode === '--live', limit);
  console.log(JSON.stringify(mode === '--live' ? summarize(rows) : await reconstruct(rows)));
}
if (require.main === module) main().catch(() => {
  console.error('Project report unavailable. Check mode, scope, stored rows and Qdrant.');
  process.exitCode = 1;
});
module.exports = { reconstruct, summarize };
