'use strict';

// For paired, offline strict-recall diagnostics. Both arms must use the same
// user-authorized, time-bounded IDs. The caller still enforces strict scope
// after retrieval, including conflicts between flat and legacy tags.
function candidateFilter(base, eligibleIds, project, prefilter) {
  const slug = typeof project === 'string' && project.trim().toLowerCase();
  if (!slug || ['*', 'all', 'any'].includes(slug) || !Array.isArray(eligibleIds) || !eligibleIds.length) {
    throw Error('Missing concrete scope or eligible IDs');
  }
  const must = [...(base?.must || []), { has_id: eligibleIds }];
  if (prefilter) must.push({ should: [
    { key: 'scope_project_slug', match: { value: slug } },
    { is_empty: { key: 'scope_project_slug' } }
  ] });
  return { ...base, must };
}

function totals() {
  return { candidates: 0, inProject: 0, atFormat: 0, formatted: 0, shown: 0, nonempty: 0 };
}

function accumulate(total, run) {
  for (const field of ['candidates', 'inProject', 'atFormat', 'formatted']) {
    if (!Number.isSafeInteger(run[field]) || run[field] < 0) throw Error('Invalid replay counter');
    total[field] += run[field];
  }
  const ids = new Set(run.ids);
  if (!Array.isArray(run.ids) || ids.size !== run.ids.length) throw Error('Invalid result IDs');
  total.shown += ids.size;
  if (ids.size) total.nonempty++;
  return ids;
}

async function compare(events, replay) {
  const report = { cases: 0, control: totals(), trial: totals(),
    gainedCases: 0, lostCases: 0, retained: 0, removed: 0, added: 0 };
  for (const event of events) {
    const a = accumulate(report.control, await replay(event, false));
    const b = accumulate(report.trial, await replay(event, true));
    report.cases++;
    if (!a.size && b.size) report.gainedCases++;
    if (a.size && !b.size) report.lostCases++;
    for (const id of a) {
      if (b.has(id)) report.retained++;
      else report.removed++;
    }
    for (const id of b) if (!a.has(id)) report.added++;
  }
  return report;
}
module.exports = { candidateFilter, compare };
