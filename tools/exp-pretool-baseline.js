#!/usr/bin/env node
'use strict';

// No inference, network, outcome labels or feedback. Only consume snapshots
// captured at decision time, never a reconstruction from today's point state.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { createInterface } = require('node:readline');
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const ref = x => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x);
const filled = x => typeof x === 'string' && !!x.trim();

function prepare(rows) {
  const calls = new Map();
  let invalid = 0, probes = 0, duplicates = 0;
  for (const row of rows) {
    if (row?.op !== 'intercept' || row.stage !== 'search_done' || row.hookEvent !== 'PreToolUse' || !row.preToolSample) continue;
    if (row.probe === true || String(row.sourceSession).startsWith('ee-smoke-')) { probes++; continue; }
    const { version, candidates, first } = row.preToolSample;
    if (version !== 1 || !ref(row.callScope) || !/^[0-9a-f]{16}$/.test(row.inputHash) ||
        ![row.toolUseId,row.sourceSession,row.runtime,row.tool,row.project_slug].every(filled) ||
        !Number.isFinite(Date.parse(row.ts)) || !Array.isArray(candidates) || candidates.length > 16 ||
        candidates.some(c => !ref(c?.ref) || !Number.isFinite(c.cosine) || !Number.isFinite(c.effective)) ||
        new Set(candidates.map(c => c.ref)).size !== candidates.length ||
        (first !== null && first !== 'OUT_OF_POOL' && !candidates.some(c => c.ref === first))) {
      invalid++;
      continue;
    }
    const session = digest([row.callScope, row.sourceSession]);
    const key = digest([session, row.runtime, row.toolUseId]);
    const safe = candidates.map(({ ref, cosine, effective }) => ({ ref, cosine, effective }))
      .sort((a,b) => a.ref.localeCompare(b.ref));
    const caseId = digest([key,row.tool,row.inputHash,row.project_slug,version,safe,first]);
    const existing = calls.get(key);
    if (!existing) calls.set(key, { caseId, session, time: Date.parse(row.ts), first, candidates: safe });
    else if (existing.caseId === caseId) duplicates++;
    else existing.conflict = true;
  }
  const cases = [...calls.values()].filter(c => !c.conflict);
  return { cases, invalid, probes, duplicates, conflicts: calls.size - cases.length };
}

const ratio = (x,n) => n ? x/n : null;
function metrics(cases, field) {
  let shown = 0, correct = 0, falseHints = 0, silent = 0;
  for (const c of cases) {
    const best = field === 'observed' ? c.first
      : [...c.candidates].sort((a,b) => b[field] - a[field])[0]?.ref;
    if (c.expected === 'NO_HINT') silent++;
    if (!best) continue;
    shown++;
    if (best === c.expected) correct++;
    if (c.expected === 'NO_HINT') falseHints++;
  }
  return { shown, correct, falseHints, precisionAt1: ratio(correct, shown),
    coverage: ratio(shown, cases.length), noHintError: ratio(falseHints, silent) };
}

function evaluate(set, labels) {
  const index = new Map(set.cases.map(c => [c.caseId, c]));
  const sessions = new Map(), seen = new Set();
  const splits = {};
  let unknown = 0;
  const labeled = [];
  for (const label of labels) {
    const c = index.get(label?.caseId);
    if (!c) throw Error('unknown case or changed snapshot');
    const { caseId, split, expected } = label;
    if (seen.has(caseId)) throw Error('duplicate label');
    seen.add(caseId);
    if (!['train','validation','test'].includes(split) ||
        !(ref(expected) || ['NO_HINT','UNKNOWN'].includes(expected))) throw Error('invalid label');
    if (sessions.has(c.session) && sessions.get(c.session) !== split) throw Error('session crosses splits');
    sessions.set(c.session,split);
    if (expected === 'UNKNOWN') { unknown++; continue; }
    if (c.first !== 'OUT_OF_POOL') labeled.push({ ...c, expected, split });
  }
  let latest = -Infinity;
  for (const name of ['train','validation','test']) {
    const rows = labeled.filter(c => c.split === name);
    if (rows.some(c => c.time <= latest)) throw Error('splits overlap in time');
    for (const c of rows) latest = Math.max(latest, c.time);
    const positives = rows.filter(c => c.expected !== 'NO_HINT');
    const retrieved = positives.filter(c => c.candidates.some(item => item.ref === c.expected)).length;
    splits[name] = { labeled: rows.length, sessions: new Set(rows.map(c => c.session)).size,
      positive: positives.length, retrievalMiss: positives.length - retrieved,
      recallAtK: ratio(retrieved, positives.length), observed: metrics(rows, 'observed'),
      cosine: metrics(rows, 'cosine'), effective: metrics(rows, 'effective') };
  }
  const { cases, ...counts } = set;
  return { ...counts, samples: cases.length, sessions: new Set(cases.map(c => c.session)).size,
    emptyPool: cases.filter(c => !c.candidates.length).length,
    outsidePool: cases.filter(c => c.first === 'OUT_OF_POOL').length,
    candidates: cases.reduce((n,c) => n+c.candidates.length,0),
    unlabeled: cases.length - seen.size, unknown, splits };
}

async function read(paths, samplesOnly) {
  const rows = [];
  let malformed = 0;
  for (const file of paths) {
    const input = file === '-' ? process.stdin : fs.createReadStream(file);
    for await (const line of createInterface({input, crlfDelay:Infinity})) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch { r = null; }
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        if (!samplesOnly) throw Error('invalid label JSONL');
        malformed++;
        continue;
      }
      if (!samplesOnly || r?.preToolSample) rows.push(r);
    }
  }
  return { rows, malformed };
}
async function main(argv) {
  const review = argv[0] === '--review';
  if (review) argv.shift();
  const labelFile = argv[0] === '--labels' ? argv.splice(0, 2)[1] : null;
  if (!argv.length || (review && labelFile)) throw Error('Pass [--review | --labels labels.jsonl] LOG [LOG ...]');
  const { rows, malformed } = await read(argv,true);
  const set = prepare(rows);
  if (!review) {
    const labels = labelFile ? (await read([labelFile],false)).rows : [];
    console.log(JSON.stringify({ malformed, ...evaluate(set,labels) },null,2));
    return;
  }
  if (malformed) console.error('Skipped malformed activity records', malformed);
  for (const {caseId, session, time, candidates, first} of set.cases) {
    if (first === 'OUT_OF_POOL') continue;
    console.log(JSON.stringify({caseId, session, time, choices:candidates.map(c => c.ref), expected:'UNKNOWN'}));
  }
}
if (require.main === module) main(process.argv.slice(2)).catch(e => {
  console.error(e.code || e.message);
  process.exitCode = 1;
});
module.exports = { prepare, evaluate };
