'use strict';

// Diagnostic only: a different project may still provide a useful broad match.
// Supply validated recall events and a caller-authorized point snapshot.
// Current metadata cannot prove historical relevance or historical access.
const normalize = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const concrete = slug => slug && !['*', 'all', 'any'].includes(slug);

const qualified = p => JSON.stringify([p.collection, p.id]);

function indexCatalog(points, identity) {
  const index = new Map();
  for (const point of points) {
    const id = identity(point);
    const { payload } = point;
    // Legacy logs lack collection. Never choose among colliding IDs.
    if (index.has(id)) { index.set(id, null); continue; }
    index.set(id, null);
    let entry;
    try { entry = JSON.parse(payload?.json); } catch { continue; }
    const created = Date.parse(entry?.createdAt);
    if (!Number.isFinite(created)) continue;
    const tags = [entry.scope?.project_slug, entry.scope?.projectSlug, entry._projectSlug,
      payload.scope_project_slug].filter(v => v != null).map(normalize);
    if (concrete(tags[0]) && tags.every(t => t === tags[0])) {
      index.set(id, { project: tags[0], created });
    }
  }
  return index;
}

function scopeAudit(events, points) {
  const legacy = indexCatalog(points, p => p.id);
  const displayed = indexCatalog(points, qualified);
  const report = { tagged: 0, untagged: 0, emptyTagged: 0, sameAnywhere: 0, sameTop5: 0,
    top5: { same: 0, different: 0, unknown: 0 } };
  for (const event of events) {
    if (event.probe === true || String(event.sourceSession || '').startsWith('ee-smoke-')) continue;
    const project = normalize(event.project_slug);
    if (!concrete(project)) { report.untagged++; continue; }
    report.tagged++;
    if (!event.surfacedIds.length) report.emptyTagged++;
    const time = Date.parse(event.ts);
    const relations = (event.displayedPrimary ?? event.surfacedIds).map(item => {
      const match = event.displayedPrimary ? displayed.get(qualified(item)) : legacy.get(item);
      if (!match || !(match.created <= time)) return 'unknown';
      return match.project === project ? 'same' : 'different';
    });
    const top = relations.slice(0, 5);
    for (const relation of top) report.top5[relation]++;
    if (top.includes('same')) report.sameTop5++;
    if (relations.includes('same')) report.sameAnywhere++;
  }
  return report;
}
module.exports = { scopeAudit };
