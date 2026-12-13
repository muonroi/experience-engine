#!/usr/bin/env node
'use strict';

// Offline only. Read explicit local logs. Keep no queries, responses or point
// text in the index, and emit only counts and rates over fixed runtime labels.
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const { isMutatingTool } = require('../.experience/src/tool-outcome');

function runtimeOf(row) {
  const rt = String(row.runtime || row.sourceRuntime || '').trim().toLowerCase();
  if (['codex', 'codex-windows', 'codex-wsl', 'codex-macos', 'codex-linux'].includes(rt)) return 'codex';
  if (['claude', 'claude-code'].includes(rt)) return 'claude-code';
  return ['gemini', 'antigravity', 'opencode'].includes(rt) ? rt : 'unknown';
}
function counters() {
  return { preRows: 0, postRows: 0, missingPreKey: 0, missingPostKey: 0, duplicates: 0,
    conflicts: 0, noPre: 0, noPost: 0, both: 0, paired: 0, ok: 0, fail: 0, unknown: 0,
    withResult: 0, sessions: 0 };
}
const rate = (n, d) => d ? n / d : null;
function finish(c) {
  return { ...c, uniqueJoinRate: rate(c.paired, c.both),
    coverage: rate(c.paired, c.both + c.noPost + c.missingPreKey),
    strictCoverage: rate(c.ok + c.fail, c.paired) };
}
function createAudit() {
  const groups = new Map();
  let excludedProbes = 0;
  function add(row) {
    if (!row || !isMutatingTool(row.tool)) return;
    const pre = row.op === 'intercept' && row.stage === 'search_done';
    const post = row.op === 'posttool' ||
      (row.op === 'hook' && row.hook === 'interceptor-post' && row.stage === 'parsed');
    if (!pre && !post) return;
    if (pre && row.hookEvent && row.hookEvent !== 'PreToolUse') return;
    if (post && row.hookEvent && !['PostToolUse', 'PostToolUseFailure'].includes(row.hookEvent)) return;
    if (row.probe === true || String(row.sourceSession || '').startsWith('ee-smoke-')) { excludedProbes++; return; }
    const runtime = runtimeOf(row);
    if (!groups.has(runtime)) groups.set(runtime, { calls: new Map(), sessions: new Set(), counts: counters() });
    const { calls, sessions, counts } = groups.get(runtime);
    counts[pre ? 'preRows' : 'postRows']++;
    const { callScope, sourceSession, toolUseId, inputHash } = row;
    if (runtime === 'unknown' || !/^[a-f0-9]{32}$/.test(callScope) ||
        ![sourceSession, toolUseId].every(x => typeof x === 'string' && x.trim()) ||
        !/^[a-f0-9]{16}$/.test(inputHash) || !row.hookEvent) {
      counts[pre ? 'missingPreKey' : 'missingPostKey']++;
      return;
    }
    sessions.add(JSON.stringify([callScope, sourceSession]));
    const key = JSON.stringify([callScope, sourceSession, toolUseId]);
    const item = calls.get(key) || { tool: row.tool, inputHash };
    if (item.tool !== row.tool || item.inputHash !== inputHash) item.conflict = true;
    const side = pre ? 'pre' : 'post';
    const outcome = row.failure === 'ok' || row.failure === 'fail' ? row.failure : 'unknown';
    if (!pre && row.hookEvent === 'PostToolUseFailure' && outcome !== 'fail') item.conflict = true;
    const fingerprint = JSON.stringify(pre
      ? [row.tool, inputHash, row.hasResult, row.surfacedCount, row.surfaced, row.project_slug]
      : [row.tool, inputHash, row.hookEvent, outcome]);
    if (!item[side]) {
      item[side] = new Set();
      if (pre) item.result = row.hasResult === true;
      else item.outcome = outcome;
    }
    if (item[side].has(fingerprint)) counts.duplicates++;
    item[side].add(fingerprint);
    if (item[side].size > 1) item.conflict = true;
    calls.set(key, item);
  }
  function report() {
    const total = counters();
    const byRuntime = {};
    for (const [runtime, group] of groups) {
      const c = { ...group.counts, sessions: group.sessions.size };
      for (const item of group.calls.values()) {
        if (item.conflict) c.conflicts++;
        if (!item.pre) { c.noPre++; continue; }
        if (!item.post) { c.noPost++; continue; }
        c.both++;
        if (item.conflict) continue;
        c.paired++;
        c[item.outcome]++;
        if (item.result) c.withResult++;
      }
      for (const k of Object.keys(total)) total[k] += c[k];
      byRuntime[runtime] = finish(c);
    }
    return { total: finish(total), byRuntime, excludedProbes };
  }
  return { add, report };
}
function audit(rows) {
  const a = createAudit();
  for (const row of rows) a.add(row);
  return a.report();
}
async function main(paths) {
  if (!paths.length) throw Error('Pass activity logs or - for stdin');
  const a = createAudit();
  let malformed = 0;
  for (const file of paths) {
    const input = file === '-' ? process.stdin : fs.createReadStream(file);
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { malformed++; continue; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) { malformed++; continue; }
      a.add(row);
    }
  }
  console.log(JSON.stringify({ ...a.report(), malformed }, null, 2));
}
if (require.main === module) main(process.argv.slice(2)).catch(err => {
  console.error(err.code || 'Provide readable activity JSONL files or -');
  process.exitCode = 1;
});
module.exports = { audit, createAudit };
