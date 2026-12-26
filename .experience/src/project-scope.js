'use strict';

// Shared with the read-only historical report. The application always calls
// the serving pass without a trace or any counterfactual options.
const _config = require('./config');
const _utils = require('./utils');
const _activity = require('./activity');

// Operator-pinned checkouts only. A parent directory, a plural suffix, or an
// alias supplied by a caller is never sufficient evidence of equivalence.
function checkout(meta) {
  const cwd = meta?.cwd;
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || /(?:^|\/)\.{1,2}(?:\/|$)|\\|\0/.test(cwd)) return null;
  const entries = _config.getConfig().projectCheckouts;
  if (!Array.isArray(entries)) return null;
  const matches = entries.filter(e => typeof e?.root === 'string' && e.root.startsWith('/') &&
    (cwd === e.root || cwd.startsWith(e.root + '/')));
  if (matches.length !== 1) return null;
  const { root, slug, legacy } = matches[0];
  const valid = x => typeof x === 'string' && /^[a-z0-9][a-z0-9._-]+$/.test(x) &&
    !['all', 'any', 'unknown'].includes(x);
  return valid(slug) && valid(legacy) && slug !== legacy && root.endsWith('/' + legacy) &&
    meta.project_slug === slug ? matches[0] : null;
}

// A per-request view, never a rewrite of the point or its feedback.
function checkoutPoint(p, binding) {
  if (!binding) return p;
  const { slug, legacy } = binding;
  const flat = p.payload?.scope_project_slug;
  let exp;
  try { exp = JSON.parse(p.payload?.json || '{}'); } catch { return null; }
  const tags = [flat, exp?.scope?.project_slug, exp?.scope?.projectSlug, exp?._projectSlug];
  if (!tags.some(t => t === legacy || t === slug)) return p;
  const excluded = exp.scope?.project_exclude;
  if (excluded != null && (!Array.isArray(excluded) || excluded.some(t => [slug, legacy].includes(norm(t))))) return null;
  if (tags.some(t => t != null && t !== flat) || !matchesProject(p, flat)) return null;
  if (flat === slug) return p;
  if (exp.scope?.project_slug !== legacy && exp.scope?.projectSlug !== legacy) return null;
  if (exp.scope.project_slug) exp.scope.project_slug = slug;
  if (exp.scope.projectSlug) exp.scope.projectSlug = slug;
  if (exp._projectSlug) exp._projectSlug = slug;
  return { ...p, payload: { ...p.payload, scope_project_slug: slug, json: JSON.stringify(exp) } };
}

function matchesProject(point, project) {
  if (!point?.id || point.payload?.scope_project_slug !== project) return false;
  try {
    const exp = JSON.parse(point.payload.json);
    return [exp.scope?.project_slug, exp.scope?.projectSlug, exp._projectSlug].every(tag =>
      tag == null || (typeof tag === 'string' && tag.trim().toLowerCase() === project));
  } catch { return false; }
}

function queryFilter(sourceMeta, filePath) {
  const orgCfg = _config.getConfig().org;
  const orgName = orgCfg && typeof orgCfg.name === 'string' ? orgCfg.name.trim().toLowerCase() : '';
  const fileIsOrgStack = orgName ? _utils.isOrgStackRepo(filePath, orgCfg) : false;
  const extra = { must: [], must_not: [], should: [] };
  if (orgName && filePath && filePath.length > 1 && !fileIsOrgStack && !filePath.startsWith("/tmp")) {
    // org filter removed — single-org brain
  }
  const callerFw = sourceMeta && typeof sourceMeta.framework === 'string'
    ? sourceMeta.framework.toLowerCase().trim() : null;
  if (callerFw) {
    // Allow points without scope_framework, points tagged 'any', or matching framework.
    extra.must.push({
      should: [
        { is_empty: { key: 'scope_framework' } },
        { key: 'scope_framework', match: { value: 'any' } },
        { key: 'scope_framework', match: { value: callerFw } },
      ],
    });
  }
  // Mirror scope_framework for scope_lang. Hard index-level filter eliminates
  // most cross-language hints up-front; the post-fetch fileMatchesLang()
  // remains the canonical alias-aware authority for legacy/comma-joined seeds.
  const callerLang = sourceMeta && typeof sourceMeta.lang === 'string'
    ? sourceMeta.lang.toLowerCase().trim() : null;
  if (callerLang) {
    extra.must.push({
      should: [
        { is_empty: { key: 'scope_lang' } },
        { key: 'scope_lang', match: { value: 'all' } },
        { key: 'scope_lang', match: { value: 'any' } },
        ...(((lang) => { const fam = ["javascript", "typescript", "ts", "tsx", "js", "jsx", "node", "nodejs"]; const vals = fam.includes(lang) ? ["javascript", "typescript"] : [lang]; return [...new Set(vals)].map((v) => ({ key: "scope_lang", match: { value: v } })); })(callerLang)),
      ],
    });
  }
  // Mirror for project_slug. The flat `scope_project_slug` is written by
  // buildScopeFlatFields for new entries + entries with legacy _projectSlug
  // at root. Untagged points still surface (is_empty branch) until backfill
  // populates them — gate becomes strict once project_slug coverage is high.
  const callerProjectSlug = sourceMeta && typeof sourceMeta.project_slug === 'string'
    ? sourceMeta.project_slug.toLowerCase().trim() : null;
  if (callerProjectSlug) {
    const binding = checkout(sourceMeta);
    extra.must.push({
      should: [
        { is_empty: { key: 'scope_project_slug' } },
        { key: 'scope_project_slug', match: { value: callerProjectSlug } },
        ...(binding ? [{ key: 'scope_project_slug', match: { value: binding.legacy } }] : []),
      ],
    });
  }
  const hasAny = extra.must.length || extra.must_not.length || extra.should.length;
  return hasAny ? extra : undefined;
}


const globalTags = new Set(['any', 'all', '*']);
const norm = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

function identitiesOf(point, exp) {
  return [exp.scope?.project_slug, exp.scope?.projectSlug, exp._projectSlug, point.payload?.scope_project_slug]
    .filter(value => value != null).map(norm);
}

// A single report affects only the reporting project for one day. Do not
// persist exclusions here or change the durable vote threshold in noise.js.
function muted(exp, project, identities, now) {
  if (!project || globalTags.has(project) || project === 'unknown' || identities.includes(project)
      || !Array.isArray(exp.noiseContextHistory)) return false;
  return exp.noiseContextHistory.some(h => {
    if (h?.reason !== 'wrong_repo' || h.verdict !== 'IRRELEVANT' ||
        norm(h.project_slug) !== project || typeof h.ts !== 'string') return false;
    const age = now - Date.parse(h.ts);
    return age >= 0 && age < 86400000;
  });
}

// Active project-first retrieval must never treat the synthetic lexical
// display score as cosine. Corroborate weaker hits in the lesson itself.
function relevant(point, exp, project, query, sharedPrinciple) {
  if (!point._lexicalOnly && Number.isFinite(point.score) && point.score >= 0.60) return true;
  if (sharedPrinciple) return false;
  const words = text => norm(text).match(/[\p{L}\p{N}_]{4,}/gu) || [];
  const omit = new Set(words(project));
  const content = new Set([...words(exp.trigger), ...words(exp.solution)]);
  const shared = [...new Set(words(query))].filter(w => !omit.has(w) && content.has(w));
  return shared.length >= 2 && shared.some(w => w.length >= 6);
}

// Re-evaluate historical contextual votes only for deliberate, corroborated
// owner queries. Stored counters and broad/passive behavior stay unchanged.
function contextualMatch(point, exp, project, query) {
  if (point._lexicalOnly || !(point.score >= 0.65) || !matchesProject(point, project) ||
      !(exp.validatedCount >= 1) || exp.demoteReason || exp.ignoreCount >= 20 ||
      !(exp.irrelevantCount >= 3)) return false;
  const counts = exp.noiseReasonCounts || {};
  const votes = Object.entries(counts);
  if (votes.some(([key,n]) => !['wrong_task','wrong_repo','wrong_language'].includes(key) ||
      !Number.isSafeInteger(n) || n < 0) ||
      votes.reduce((sum,[,n]) => sum+n, 0) !== exp.irrelevantCount) return false;
  const words = text => norm(text).match(/[\p{L}\p{N}_]{4,}/gu) || [];
  const content = new Set([...words(exp.trigger), ...words(exp.solution)]);
  const omit = new Set(words(project));
  const shared = [...new Set(words(query))].filter(w => !omit.has(w) && content.has(w));
  return shared.length >= 2 && shared.some(w => w.length >= 6);
}

// Remote worktrees have no resolvable .git directory on the brain. Require
// agreement between the client slug and the layout, never the branch name.
function worktreeRoot(meta) {
  const cwd = typeof meta?.cwd === 'string' ? meta.cwd.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const project = meta?.project_slug;
  const match = cwd.match(/\/([^/]+)\/\.claude\/worktrees\/[a-z0-9][a-z0-9._-]*$/i);
  if (!match || !/^[a-z0-9][a-z0-9._-]+$/.test(project || '') ||
      ['all', 'any', 'unknown'].includes(project) || match[1].toLowerCase() !== project ||
      !_utils.isAbsolutePath(cwd) || /\/\/|(?:^|\/)\.{1,2}(?:\/|$)|[$~\x00]/.test(cwd) ||
      _utils.extractCanonicalProjectSlug(cwd) !== project) return null;
  return cwd;
}

// Only equate a Git Bash drive spelling with its exact Windows counterpart.
// Never fold case for a POSIX tail, resolve traversal or accept a sibling.
function worktreePath(path, root) {
  if (typeof path !== 'string' || !root) return null;
  let value = path.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-z]:\//i.test(root) && /^\/[a-z]\//i.test(value) &&
      value[1].toLowerCase() === root[0].toLowerCase()) value = root[0] + ':' + value.slice(2);
  return value;
}

// A broad lookup without an embedding has no evidence for crossing a
// project boundary. Restrict it to shared, curated principles with a
// substantial match in the title as well as the complete lesson.
const genericWords = new Set('that this from with have when what where which about into should does using these then they your their'.split(' '));
function sharedTerms(text) {
  return new Set((norm(text).match(/[\p{L}\p{N}_]{4,}/gu) || [])
    .filter(w => !genericWords.has(w) && /\p{L}/u.test(w)));
}

function strongSharedText(point, terms) {
  if (!point?.id || point._collection !== 'experience-principles') return false;
  let exp;
  try { exp = JSON.parse(point.payload.json); } catch { return false; }
  if (exp?.createdFrom !== 'seed-memory-import' || exp.provenance?.kind !== 'memory-import' ||
      exp.nodeKind || exp.superseded || exp.demoteReason || !exp.solution ||
      exp.irrelevantCount >= 3 || !identitiesOf(point, exp).every(tag => globalTags.has(tag))) return false;
  if (exp.scope != null && (typeof exp.scope !== 'object' || Array.isArray(exp.scope) ||
      Object.keys(exp.scope).some(k => k !== 'project_slug' && k !== 'projectSlug'))) return false;
  const title = sharedTerms([norm(exp.trigger), norm(exp.question)].join(' '));
  const body = sharedTerms(exp.solution);
  const shared = [...terms].filter(w => title.has(w) || body.has(w));
  return shared.length >= 3 && shared.length * 2 >= terms.size &&
    shared.filter(w => title.has(w)).length >= 2 && shared.some(w => w.length >= 5);
}

// The local text index is allowed to substitute only for a concrete owner.
function strongProjectText(point, project, query, guidesOnly) {
  if (!matchesProject(point, project)) return false;
  const exp = JSON.parse(point.payload.json);
  if (guidesOnly && (exp.nodeKind !== 'project-guide' ||
      exp.provenance?.source !== 'memory:project-source')) return false;
  // A BM25 score is not a cosine. Require two distinct shared words even
  // in strict mode and confirm all the guide's topic groups before capping.
  return matchesGuide(point, exp, project, query) &&
    relevant({ _lexicalOnly: true }, exp, project, query, false);
}

// A project name by itself or a generic keyword is not topical evidence.
function matchesGuide(point, exp, project, query) {
  if (exp?.nodeKind !== 'project-guide') return true;
  if (!project || globalTags.has(project) || project === 'unknown' ||
      !matchesProject(point, project) || exp.scope?.project_slug !== project) return false;
  const groups = exp.scope.topicGroups;
  if (!Array.isArray(groups) || groups.length < 2 || groups.length > 6) return false;
  const tokens = new Set(norm(query).match(/[\p{L}\p{N}_]+/gu) || []);
  return groups.every(group => Array.isArray(group) && group.length <= 24 &&
    group.some(word => typeof word === 'string' && word.length >= 3 && tokens.has(word)));
}

function createFilter(sourceMeta, filePath, recallMode = false, strictProject = false, projectFirstQuery = null, actionQuery = projectFirstQuery) {
  const now = Date.now();
  const binding = recallMode ? null : checkout(sourceMeta);
  // Collections whose seeds are language/framework-specific. For these we
  // enforce strict scope: unscoped hints, mismatched lang, mismatched
  // framework, or mismatched project_slug all get dropped. Without this,
  // 92% C# behavioral seeds (1337/1442) leaked into non-C# repos because
  // the legacy filter's `is_empty` pass let unscoped seeds + framework=any
  // surface for any caller. `experience-principles` is intentionally
  // generic — kept permissive.
  const STRICT_SCOPE_COLLECTIONS = new Set(['experience-behavioral', 'experience-selfqa']);

  function applyScopeFilter(points, collectionName, trace = null) {
    function reject(reason, n = 1) {
      if (trace && n) trace.losses[reason] = (trace.losses[reason] || 0) + n;
      return false;
    }
    if (binding) points = points.map(p => checkoutPoint(p, binding)).filter(p => p || reject('project'));
    const callerLang = sourceMeta && typeof sourceMeta.lang === 'string'
      ? sourceMeta.lang.toLowerCase().trim() : null;
    const callerProjectSlug = sourceMeta && typeof sourceMeta.project_slug === 'string'
      ? sourceMeta.project_slug.toLowerCase().trim() : null;
    // Bail entirely only when neither filePath nor callerLang is known —
    // otherwise foreign-language hints leak through for Bash/UserPromptSubmit
    // hooks (no filePath) and the Qdrant pre-filter cannot help because
    // scope_lang is stored nested inside payload.json, not as a flat key.
    // For STRICT collections (behavioral/selfqa), zero caller context is
    // worst case: every cross-language seed surfaces. Drop the entire
    // strict-collection batch and keep only the permissive principles
    // collection visible until the caller provides scope.
    if (!recallMode && !filePath && !callerLang) {
      if (!STRICT_SCOPE_COLLECTIONS.has(collectionName || '')) return points;
      reject('missingContext', points.length);
      return [];
    }
    const fileExt = filePath ? (filePath.replace(/\\/g, '/').split('.').pop()?.toLowerCase() || '') : '';
    const JS_FAMILY = new Set(['ts', 'tsx', 'js', 'jsx']);
    const CSS_FAMILY = new Set(['css', 'scss', 'less', 'sass']);
    const CS_FAMILY = new Set(['cs', 'fs']);
    const LANG_ALIAS = {
      csharp: 'c#', 'c-sharp': 'c#', dotnet: 'c#', '.net': 'c#',
      fsharp: 'f#',
      ts: 'typescript', tsx: 'typescript',
      js: 'javascript', jsx: 'javascript', nodejs: 'javascript', node: 'javascript',
    };
    const callerLangNorm = callerLang ? (LANG_ALIAS[callerLang] || callerLang) : null;
    // Explicit broad recall retains cross-project results, except learned
    // exclusions and recent reporter-specific feedback.
    if (recallMode) {
      return points.filter(p => {
        try {
          const exp = JSON.parse(p.payload?.json || '{}');
          if (!matchesGuide(p, exp, callerProjectSlug, actionQuery)) return false;
          const tags = identitiesOf(p, exp);
          if (muted(exp, callerProjectSlug, tags, now)) return false;
          if (strictProject || projectFirstQuery !== null) {
            if (!callerProjectSlug || globalTags.has(callerProjectSlug)) return false;
            const local = tags.length > 0 && tags.every(t => t === callerProjectSlug);
            const shared = !strictProject && collectionName === 'experience-principles' &&
              tags.every(t => globalTags.has(t));
            if (!local && !shared) return false;
            if (!strictProject) {
              if (!relevant(p, exp, callerProjectSlug, projectFirstQuery, shared)) return false;
              p._sharedPrinciple = shared;
              p._contextualMatch = local && contextualMatch(p, exp, callerProjectSlug, projectFirstQuery);
            }
          }
          if (Array.isArray(exp.scope?.lang_exclude) && callerLang) {
            const ex = exp.scope.lang_exclude.map(x => String(x).toLowerCase().trim());
            if (ex.includes(callerLang) || ex.includes(callerLangNorm)) return false;
          }
          if (Array.isArray(exp.scope?.project_exclude) && callerProjectSlug) {
            const ex = exp.scope.project_exclude.map(x => String(x).toLowerCase().trim());
            if (ex.includes(callerProjectSlug)) return false;
          }
          return true;
        } catch (err) {
          // Legacy recall keeps malformed payloads; strict recall cannot prove
          // their identity and rejects them. Both paths record the failure.
          _activity.activityLog({ op: 'recall-scope-parse-fail', id: p?.id, collection: collectionName, error: err?.message });
          return !strictProject && projectFirstQuery === null;
        }
      });
    }
    const root = worktreeRoot(sourceMeta);
    const localDirectory = root && worktreePath(filePath, root) === root;
    function fileMatchesLang(scopeLang) {
      if (!scopeLang) return true;
      // Comma-joined seeds (legacy data) → match if ANY token matches.
      const raw = String(scopeLang).toLowerCase().trim();
      if (raw === 'all' || raw === 'any') return true;
      const tokens = raw.split(/[,/|]/).map(t => t.trim()).filter(Boolean);
      if (tokens.length > 1) return tokens.some(t => fileMatchesLang(t));
      let sl = tokens[0] || raw;
      if (LANG_ALIAS[sl]) sl = LANG_ALIAS[sl];
      // Caller-supplied lang takes precedence when no file extension is
      // available (Bash/UserPromptSubmit hooks). Direct string compare —
      // both sides already aliased.
      const dir = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (callerLangNorm && (!filePath || localDirectory || (sourceMeta.cwd && dir(filePath) === dir(sourceMeta.cwd)))) {
        const JS_FAM = new Set(["javascript", "typescript"]);
        if (JS_FAM.has(sl) && JS_FAM.has(callerLangNorm)) return true;
        return sl === callerLangNorm;
      }
      if (sl === 'c#') return CS_FAMILY.has(fileExt);
      if (sl === 'javascript' || sl === 'typescript') return JS_FAMILY.has(fileExt);
      if (sl === 'css') return CSS_FAMILY.has(fileExt);
      if (filePath) {
        const detected = (_utils.detectContext(filePath) || '').toLowerCase();
        return detected === sl || detected.startsWith(sl);
      }
      return true;
    }
    // Caller-provided framework hint (e.g. PreToolUse hook that inspected csproj/package.json).
    // Filter is opt-in: when absent, framework dimension passes through. Avoids fragile
    // path-pattern detection inside the hot path while still letting future callers narrow.
    const callerFramework = sourceMeta && typeof sourceMeta.framework === 'string'
      ? sourceMeta.framework.toLowerCase().trim() : null;
    const isStrict = STRICT_SCOPE_COLLECTIONS.has(collectionName || '');
    return points.filter(p => {
      try {
        const exp = JSON.parse(p.payload?.json || '{}');
        if (!matchesGuide(p, exp, callerProjectSlug, actionQuery)) return reject('guideTopic');
        // Framework gate (opt-in): when caller asserts a framework AND the hint is tagged
        // to a different specific framework, drop. 'any' / undefined on the hint passes.
        if (callerFramework && exp.scope?.framework) {
          const hintFw = String(exp.scope.framework).toLowerCase().trim();
          if (hintFw && hintFw !== 'any' && hintFw !== callerFramework) return reject('framework');
        }
        // Project gate: when both sides carry a project_slug AND they differ,
        // drop. Catches cross-repo leakage even when lang/framework agree
        // (e.g., two TypeScript Muonroi repos with different patterns).
        const pointProjectSlug = exp.scope?.project_slug || exp.scope?.projectSlug || null;
        if (callerProjectSlug && pointProjectSlug) {
          const hintSlug = String(pointProjectSlug).toLowerCase().trim();
          if (hintSlug && hintSlug !== callerProjectSlug) return reject('project');
        }
        // Learned exclusion gates (populated by evolve Step 3d scope narrowing
        // from noiseContextHistory). Drop when caller lang/project appears in
        // the entry's exclusion list.
        if (Array.isArray(exp.scope?.lang_exclude) && callerLang) {
          const excludes = exp.scope.lang_exclude.map((x) => String(x).toLowerCase().trim());
          if (excludes.includes(callerLang) || excludes.includes(callerLangNorm)) return reject('excludedLanguage');
        }
        if (Array.isArray(exp.scope?.project_exclude) && callerProjectSlug) {
          const excludes = exp.scope.project_exclude.map((x) => String(x).toLowerCase().trim());
          if (excludes.includes(callerProjectSlug)) return reject('excludedProject');
        }
        // Lang gate. In STRICT collections (behavioral, selfqa) we require
        // an explicit lang scope: unscoped seeds in those collections are
        // legacy/cross-context bleed (1337/1442 behavioral seeds are C#,
        // unscoped seeds are statistically near-certain wrong_repo). In
        // permissive collections (principles) unscoped passes — they are
        // intentional cross-cutting principles.
        if (!exp.scope?.lang) {
          if (isStrict && callerLang) {
            // Only the isolated counterfactual can take this path. Require
            // consistent project identity and no learned language exclusions.
            if (trace?.allowMissing && matchesProject(p, callerProjectSlug) &&
                [exp.scope?.lang_exclude, exp.scope?.project_exclude].every(
                  list => list == null || (Array.isArray(list) && !list.length))) return true;
            return reject('missingLanguage');
          }
          return true;
        }
        return fileMatchesLang(exp.scope.lang) || reject('language');
      } catch { return true; }
    });
  }

  return applyScopeFilter;
}

module.exports = { worktreeRoot, worktreePath, matchesProject, queryFilter, createFilter, checkout, checkoutPoint,
  strongProjectText, sharedTerms, strongSharedText };
