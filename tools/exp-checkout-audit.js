#!/usr/bin/env node
'use strict';

// Run on the brain. Only counts leave the process. Never mutate a point,
// replay feedback, infer a verdict from missing labels or print user content.
const { matchesProject } = require('../.experience/src/project-scope');
function audit(points, slug, legacy) {
  const counts = { total: 0, inconsistent: 0, blocked: 0, lastWrongRepo: 0,
    sameOnly: 0, otherOnly: 0, mixed: 0, unknown: 0, otherReasons: 0 };
  for (const p of points) {
    counts.total++;
    const tag = p.payload?.scope_project_slug;
    if (![slug, legacy].includes(tag) || !matchesProject(p,tag)) { counts.inconsistent++; continue; }
    const d = JSON.parse(p.payload.json);
    if (!(d.irrelevantCount >= 3 || (d.ignoreCount >= 20 && !d.hitCount))) continue;
    counts.blocked++;
    if (d.lastNoiseReason !== 'wrong_repo') continue;
    counts.lastWrongRepo++;
    const history = Array.isArray(d.noiseContextHistory) ? d.noiseContextHistory : [];
    const contexts = history.filter(e => e?.reason === 'wrong_repo').map(e => e.project_slug);
    const same = contexts.some(t => t === slug || t === legacy);
    const other = contexts.some(t => t && t !== slug && t !== legacy);
    if (Object.keys(d.noiseReasonCounts || {}).some(k => k !== 'wrong_repo' && d.noiseReasonCounts[k] > 0))
      counts.otherReasons++;
    if (!contexts.length || contexts.some(t => typeof t !== 'string' || !t.trim() ||
        ['any','unknown','all','*'].includes(t)) || contexts.length < d.noiseReasonCounts?.wrong_repo)
      counts.unknown++;
    else if (same && other) counts.mixed++;
    else if (same) counts.sameOnly++;
    else counts.otherOnly++;
  }
  return counts;
}
async function main(slug, legacy) {
  if (![slug,legacy].every(t => typeof t === 'string' && /^[a-z0-9][a-z0-9._-]+$/.test(t)) || slug === legacy)
    throw Error('Provide two distinct project slugs');
  const q = require('../.experience/src/qdrant');
  if (!await q.checkQdrant()) throw Error('Qdrant unavailable');
  const output = {};
  for (const project of [slug,legacy]) {
    const points = [];
    for (const tier of ['principles','behavioral','selfqa']) {
      const rows = await q.scrollCollection('experience-'+tier,
        { must: [{key:'scope_project_slug',match:{value:project}}] },512,AbortSignal.timeout(5000));
      if (rows.length >= 512 || rows.some(p => p.payload?.scope_project_slug !== project))
        throw Error('Incomplete or unscoped result');
      points.push(...rows);
    }
    if (!points.length) throw Error('Empty project');
    output[project] = audit(points,slug,legacy);
  }
  return output;
}
if (require.main === module) main(...process.argv.slice(2)).then(r=>console.log(JSON.stringify(r)))
  .catch(()=>{ console.error('Audit unavailable or incomplete. Check project slugs and Qdrant.'); process.exitCode=1; });
module.exports = {audit};
