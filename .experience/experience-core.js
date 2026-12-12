#!/usr/bin/env node
/**
 * experience-core.js — Thin facade for Experience Engine modules.
 * Used by Claude Code, Gemini CLI, and Codex CLI hooks.
 * Zero npm dependencies. Node.js 22+ native fetch only.
 *
 * API:
 *   intercept(toolName, toolInput, signal) → string | null
 *   extractFromSession(sessionLog)        → void (stores to Qdrant)
 *   getEmbeddingRaw(text, signal)         → number[] | null
 *
 * All logic lives in src/ modules. This file re-exports the public API.
 */

'use strict';

const _config = require('./src/config');
const _embedding = require('./src/embedding');
const _utils = require('./src/utils');
const _qdrant = require('./src/qdrant');
const _session = require('./src/session');
const _context = require('./src/context');
const _scoring = require('./src/scoring');
const _noise = require('./src/noise');
const _brainllm = require('./src/brain-llm');
const _format = require('./src/format');
const _graph = require('./src/graph');
const _evolution = require('./src/evolution');
const _router = require('./src/router');
const _activity = require('./src/activity');
const _toolOutcome = require('./src/tool-outcome');
const _hittrack = require('./src/hittrack');
const _intercept = require('./src/intercept');
const _stance = require('./src/stance-weights');
const _brief = require('./src/brief');
const _fusion = require('./src/fusion');
const _logger = require('./src/logger');
const _experiment = require('./src/experiment');

// Wire the config-level activityLog stub to the real file logger. config.js
// exposes activityLog as a setter-guarded no-op (to avoid a require cycle with
// activity.js); modules that log through ./config — notably src/embedding.js
// logCostCall('embed', …) — silently drop their events until this runs. Without
// it, no embed cost-calls are ever written and /health embed status is stuck at
// "unknown". experience-core is the shared entry the server loads, so wiring
// here covers every server-side embedding path.
_config.setActivityLog(_activity.activityLog);

// --- Constants ---
const { COLLECTIONS, EDGE_COLLECTION } = _intercept;

const EXP_USER = _config.EXP_USER;

// Keep both arms isolated until the server chooses which lines drive feedback.
function renderRecallV1(ordered, budget, project, query, rejected, primary) {
  const confidenceCtx = { model: 'active-shadow-v1', recallMode: true, project, query };
  const additions = rejected.filter(({ point, exp }) =>
    _scoring.confidenceGateDecision(point, exp, confidenceCtx).mode === confidenceCtx.model
  ).map(({ point }) => point);
  const lineByPoint = new Map();
  for (const [line, point] of primary) lineByPoint.set(point, line);
  // Use the real formatter for additions, including all remaining hard gates.
  if (additions.length) _format.formatPoints(additions, {
    skipSearchScoreGate: true, confidenceCtx,
    onLine(line, point) { lineByPoint.set(point, line); },
  });
  const identity = new Map();
  for (const point of ordered) {
    const line = lineByPoint.get(point);
    if (line && !identity.has(line)) identity.set(line, point);
  }
  return { lines: _format.applyBudget([...identity.keys()], budget), identity };
}

function recallSummary(lines, identity) {
  const rendered = _session.dedupeSuggestionLines(lines);
  const top5 = rendered.slice(0, 5).map(line => {
    const point = identity.get(line);
    return { collection: point._collection, id: point.id };
  });
  return { version: 1, count: rendered.length, top5 };
}

// No vectors, solution text or raw IDs. A changed solution gets a new label
// reference. Keep the first displayed primary line separate from NO_HINT
// when it is outside this deliberately strict project-only sample.
function candidateObserver(project) {
  const counts = { localCommand: 0, localFile: 0, unsafe: 0, superseded: 0, permanentNoise: 0,
    irrelevant: 0, negative: 0, missingProject: 0, conflictingProject: 0 };
  function count(reason) { counts[reason]++; }
  const byPoint = new Map();
  const refs = new Set();
  const keys = new Set();
  const scope = _toolOutcome.callScope(_config.getExpUser());
  function onCandidate(point, exp) {
    if (point._lexicalOnly || point._graphEdge || !point.id || !point._collection ||
        !Number.isFinite(point.score) || !Number.isFinite(point._effectiveScore)) return;
    const tags = [exp.scope?.project_slug, exp.scope?.projectSlug, exp._projectSlug, point.payload?.scope_project_slug]
      .filter(tag => tag != null);
    if (!tags.length) return count('missingProject');
    if (tags.some(tag => typeof tag !== 'string' || tag.trim().toLowerCase() !== project)) return count('conflictingProject');
    keys.add(_utils.pointSourceKey(point));
    if (refs.size >= 16) return;
    const ref = require('node:crypto').createHash('sha256')
      .update(JSON.stringify([scope, project, point._collection, point.id, exp.solution])).digest('hex').slice(0, 32);
    if (refs.has(ref)) return;
    refs.add(ref);
    byPoint.set(point, { ref, cosine: point.score, effective: point._effectiveScore });
  }
  function snapshot(lines, pointByLine) {
    const first = lines.length ? byPoint.get(pointByLine.get(lines[0]))?.ref || 'OUT_OF_POOL' : null;
    return { version: 1, first, candidates: [...byPoint.values()], counts };
  }
  return { onCandidate, snapshot, count, keys };
}

// One remote search per learned tier. Both share a deadline, including
// when a stalled client does not honour cancellation.
async function probeProject(vector, filter, project, parent) {
  const start = Date.now();
  const controller = new AbortController();
  const abort = () => controller.abort();
  let timer;
  try {
    if (parent?.aborted) return { status: 'cancelled' };
    parent?.addEventListener('abort', abort, { once: true });
    const deadline = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      timer = setTimeout(abort, 50);
    });
    const strict = { ...filter, must: [...(filter?.must || []), { key: 'scope_project_slug', match: { value: project } }] };
    const requests = [1, 2].map(i => _qdrant.searchCollection(COLLECTIONS[i].name, vector, 32,
      controller.signal, strict, { remoteOnly: true }));
    const pools = await Promise.race([Promise.all(requests), deadline]);
    return { status: 'ok', searchMs: Date.now() - start, pools };
  } catch {
    const status = parent?.aborted ? 'cancelled' : controller.signal.aborted ? 'timeout' : 'unavailable';
    return { status, searchMs: Date.now() - start };
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
    abort();
  }
}

function matchesProject(point, project) {
  if (!point?.id || point.payload?.scope_project_slug !== project) return false;
  try {
    const exp = JSON.parse(point.payload.json);
    return [exp.scope?.project_slug, exp.scope?.projectSlug, exp._projectSlug].every(tag =>
      tag == null || (typeof tag === 'string' && tag.trim().toLowerCase() === project));
  } catch { return false; }
}

// --- interceptWithMeta: main entry point ---

async function interceptWithMeta(toolName, toolInput, signal, meta, options) {
  const sourceMeta = _utils.normalizeSourceMeta(meta);
  const runtime = _utils.resolveRuntimeFromSourceMeta(sourceMeta, _utils.detectRuntime(toolName));
  // options.fast forces the realtime fast path (skips the ~8s brainRelevanceFilter
  // LLM call + router). Used by latency-bound callers like the prompt risk gate,
  // where a synchronous hook cannot block for the full ~10s recall: a fast recall
  // (embed + raw-cosine search, no LLM rerank) returns in ~1.5-2s and still carries
  // [id col] handles. Explicit exp-recall.js / MCP ee.query keep the full pipeline.
  const hookRealtimeFastPath = _intercept.isHookRealtimeFastPath(toolName, sourceMeta) || !!(options && options.fast);
  const skipRoute = !!(options && options.skipRoute);
  // Active recall (semantic-search mode): rank by raw cosine and drop the
  // passive-hint noise-control gates (positive scope filters + min-search-score
  // floor). Integrity gates (superseded / permanent-noise / irrelevant / learned
  // exclusions / min-confidence) remain in force. See /api/recall (server.js).
  const recallMode = !!(options && options.recallMode);
  const strictProject = recallMode && options?.strictProject === true;
  if (_intercept.isReadOnlyCommand(toolName, toolInput)) return { suggestions: null, surfacedIds: [] };

  // Session holdout (docs/specs/2026-09-25-hint-lift-and-bayesian-confidence.md §3
  // A3), resolved ONCE per intercept. null unless an experiment flag is on, so the
  // default path is untouched. A control session gets no passive engine output:
  // no search, so no suggestions, no recordSurface, no trackSuggestions — and the
  // marker lets the hooks drop their own nudges too. Active recall is never held
  // out (recallMode → no experiment): the CLI sends no session id to attribute it
  // to, so the estimand is the effect of PASSIVE output only.
  const experiment = recallMode ? null : _experiment.resolveInterceptExperiment(sourceMeta);
  const holdout = experiment ? experiment.holdout : null;
  if (holdout) {
    _experiment.noteSessionArm({ sessionId: experiment.sessionId, experiment: holdout.experiment, arm: holdout.arm, salt: holdout.salt, runtime: experiment.runtime });
    if (holdout.arm === 'control') {
      return { suggestions: null, surfacedIds: [], route: null, experiment: _experiment.holdoutMarker(holdout) };
    }
  }
  // Confidence model (spec §3 B4), also resolved once: a beta ctx only when this
  // session's passive path is decided by beta; shadow additionally runs the beta
  // pipeline for logging. null ctx = the legacy path, byte for byte. Recall never
  // gets a ctx (experiment is null for recall), nor do the brief, evolve or tools.
  const model = experiment ? experiment.model : null;
  if (model && model.assigned) {
    _experiment.noteSessionArm({ sessionId: experiment.sessionId, experiment: model.assigned.experiment, arm: model.assigned.arm, salt: model.assigned.salt, runtime: experiment.runtime });
  }
  const confidenceCtx = model && model.arm === 'beta' ? _scoring.buildConfidenceCtx({ model: 'beta', sessionId: experiment.sessionId }) : null;
  const shadowCtx = model && model.mode === 'shadow' ? _scoring.buildConfidenceCtx({ model: 'beta', sessionId: experiment.sessionId }) : null;
  const interceptId = experiment ? require('crypto').randomUUID() : null;

  const query = _utils.buildQuery(toolName, toolInput);
  const filePath = toolInput?.file_path || toolInput?.path || _utils.extractProjectPath(toolInput) || '';
  const queryDomain = _utils.detectContext(filePath);
  const queryProjectSlug = (sourceMeta && typeof sourceMeta.project_slug === 'string' && sourceMeta.project_slug.trim() ? sourceMeta.project_slug.toLowerCase().trim() : null) || _utils.extractProjectSlug(filePath) || null;
  const actionKind = _intercept.classifyActionKind(toolName, toolInput || {}, filePath);
  const vector = await _embedding.getEmbedding(query, signal);
  if (!vector) return null;

  const routePromise = !hookRealtimeFastPath && !skipRoute && _router.isRouterEnabled()
    ? _router.routeModel(query, { files: [filePath].filter(Boolean), domain: queryDomain }, runtime).catch(() => null)
    : Promise.resolve(null);

  // Pre-filter at Qdrant index level so top-K isn't wasted on points the
  // post-filter would drop. Critical for foreign-repo intercepts where the
  // brain is org-doc-dominated — without this, top-2 principles can be 100%
  // org-doc, all dropped, leaving zero surfaces despite common-doc existing.
  // Active recall: no index-level scope pre-filter. The passive-hint pipeline
  // restricts the Qdrant search to matching scope_lang/scope_project_slug/
  // scope_framework BEFORE fetch — which would drop cross-repo / cross-language
  // lessons before the relaxed post-filter (applyScopeFilter recall branch) and
  // raw-cosine ranking ever see them. User isolation is still enforced inside
  // searchCollection (buildQdrantUserFilter), independent of this extraFilter.
  const queryFilter = recallMode ? undefined : (() => {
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
      extra.must.push({
        should: [
          { is_empty: { key: 'scope_project_slug' } },
          { key: 'scope_project_slug', match: { value: callerProjectSlug } },
        ],
      });
    }
    const hasAny = extra.must.length || extra.must_not.length || extra.should.length;
    return hasAny ? extra : undefined;
  })();

  // Active recall casts a wider net (recallTopK) than precision-tuned passive
  // hints (topK), because recall drops the score floor and fuses a lexical leg.
  const tkFor = (i) => (recallMode ? (COLLECTIONS[i].recallTopK || COLLECTIONS[i].topK) : COLLECTIONS[i].topK);

  // Raw catalog rows share the principles collection but lack the JSON
  // required by formatPoints. Exclude them before they consume the top K.
  const principlesFilter = {
    ...queryFilter,
    must_not: [...(queryFilter?.must_not || []), { is_empty: { key: 'json' } }],
  };
  const sampled = process.env.EXPERIENCE_PRETOOL_SAMPLE === 'v1' && !recallMode && _intercept.isActionKnownHook(toolName) &&
    (options?.hookEvent || 'PreToolUse') === 'PreToolUse' && sourceMeta.sourceSession &&
    typeof options?.toolUseId === 'string' && options.toolUseId.trim() &&
    _utils.isCanonicalProjectSlug(sourceMeta.project_slug) && !['*', 'any', 'all', 'unknown'].includes(queryProjectSlug);
  const projectProbe = sampled && process.env.EXPERIENCE_PROJECT_SHADOW === 'v1'
    ? probeProject(vector, queryFilter, queryProjectSlug, signal) : null;
  const searchResults = await Promise.all([
    _qdrant.searchCollection(COLLECTIONS[0].name, vector, tkFor(0), signal, principlesFilter),
    _qdrant.searchCollection(COLLECTIONS[1].name, vector, tkFor(1), signal, queryFilter),
    _qdrant.searchCollection(COLLECTIONS[2].name, vector, tkFor(2), signal, queryFilter),
    routePromise,
  ]);
  let t0 = searchResults[0], t1 = searchResults[1], t2 = searchResults[2];
  const routeResult = searchResults[3];

  // Hybrid lexical leg: run a lexical leg alongside the dense-vector leg and
  // fuse per collection with Reciprocal Rank Fusion, so an experience that
  // matches strongly on EITHER semantics OR exact terms surfaces. The lexical
  // leg prefers Qdrant NATIVE BM25 (scored sparse vector, idf modifier); on a
  // collection not yet migrated to sparse, searchCollectionSparse returns [] and
  // we fall back to the boolean MatchText leg (app-side ranked). A dead lexical
  // leg just leaves the vector leg untouched — neither mode ever breaks.
  //
  // RECALL: full hybrid (lexical-only hits kept, wide net, floor dropped later).
  // PASSIVE (opt-in via getPassiveHybrid, OFF by default): precision-guarded —
  // lexical-only hits are CAPPED (passiveLexicalMaxAdds) and given a borderline
  // display score (passiveLexicalDisplayScore ≈ floor+0.10), so the existing
  // scope + confidence + precision gates downstream decide whether they surface,
  // rather than a new threshold. Vector-origin hits are only re-ranked.
  const passiveHybrid = !recallMode && _config.getPassiveHybrid();
  if (recallMode || passiveHybrid) {
    const lexicalLeg = async (i) => {
      const filter = i === 0 ? principlesFilter : queryFilter;
      const sparse = await _qdrant.searchCollectionSparse(COLLECTIONS[i].name, query, tkFor(i), signal, filter);
      if (sparse.length > 0) return { points: sparse, preranked: true };
      const lexical = await _qdrant.searchCollectionLexical(COLLECTIONS[i].name, query, tkFor(i), signal, filter);
      return { points: lexical, preranked: false };
    };
    const fuseOpts = (preranked) => (passiveHybrid
      ? { preranked, maxLexicalOnly: _config.getPassiveLexicalMaxAdds(), lexicalDisplayScore: _config.getPassiveLexicalDisplayScore() }
      : { preranked });
    const [l0, l1, l2] = await Promise.all([lexicalLeg(0), lexicalLeg(1), lexicalLeg(2)]);
    t0 = _fusion.hybridFuse(t0, l0.points, query, fuseOpts(l0.preranked));
    t1 = _fusion.hybridFuse(t1, l1.points, query, fuseOpts(l1.preranked));
    t2 = _fusion.hybridFuse(t2, l2.points, query, fuseOpts(l2.preranked));
  }

  // Collections whose seeds are language/framework-specific. For these we
  // enforce strict scope: unscoped hints, mismatched lang, mismatched
  // framework, or mismatched project_slug all get dropped. Without this,
  // 92% C# behavioral seeds (1337/1442) leaked into non-C# repos because
  // the legacy filter's `is_empty` pass let unscoped seeds + framework=any
  // surface for any caller. `experience-principles` is intentionally
  // generic — kept permissive.
  const STRICT_SCOPE_COLLECTIONS = new Set(['experience-behavioral', 'experience-selfqa']);

  function applyScopeFilter(points, collectionName) {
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
      return STRICT_SCOPE_COLLECTIONS.has(collectionName || '') ? [] : points;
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
    // Active recall: pure semantic mode. Skip the positive lang/framework/project
    // gates entirely; honor only learned exclusions (evolve Step 3d scope
    // narrowing from confirmed noise). Cross-repo / cross-language lessons are
    // allowed to surface and are ranked by raw cosine upstream. Superseded /
    // permanent-noise / irrelevant entries are still dropped by formatPoints.
    if (recallMode) {
      return points.filter(p => {
        try {
          const exp = JSON.parse(p.payload?.json || '{}');
          if (strictProject) {
            // Strict recall is project-only: untagged/global/contradictory
            // identities cannot establish isolation, including legacy payloads.
            const identities = [exp.scope?.project_slug, exp.scope?.projectSlug,
              exp._projectSlug, p.payload?.scope_project_slug]
              .filter(value => value !== undefined && value !== null);
            if (!callerProjectSlug || ['any', 'all', '*'].includes(callerProjectSlug) || identities.length === 0 || identities.some(value =>
              typeof value !== 'string' || value.trim().toLowerCase() !== callerProjectSlug)) return false;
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
          return !strictProject;
        }
      });
    }
    function fileMatchesLang(scopeLang) {
      if (!scopeLang) return true;
      // Comma-joined seeds (legacy data) → match if ANY token matches.
      const raw = String(scopeLang).toLowerCase().trim();
      if (raw === 'all') return true;
      const tokens = raw.split(/[,/|]/).map(t => t.trim()).filter(Boolean);
      if (tokens.length > 1) return tokens.some(t => fileMatchesLang(t));
      let sl = tokens[0] || raw;
      if (LANG_ALIAS[sl]) sl = LANG_ALIAS[sl];
      // Caller-supplied lang takes precedence when no file extension is
      // available (Bash/UserPromptSubmit hooks). Direct string compare —
      // both sides already aliased.
      if (!filePath && callerLangNorm) {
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
        // Framework gate (opt-in): when caller asserts a framework AND the hint is tagged
        // to a different specific framework, drop. 'any' / undefined on the hint passes.
        if (callerFramework && exp.scope?.framework) {
          const hintFw = String(exp.scope.framework).toLowerCase().trim();
          if (hintFw && hintFw !== 'any' && hintFw !== callerFramework) return false;
        }
        // Project gate: when both sides carry a project_slug AND they differ,
        // drop. Catches cross-repo leakage even when lang/framework agree
        // (e.g., two TypeScript Muonroi repos with different patterns).
        const pointProjectSlug = exp.scope?.project_slug || exp.scope?.projectSlug || null;
        if (callerProjectSlug && pointProjectSlug) {
          const hintSlug = String(pointProjectSlug).toLowerCase().trim();
          if (hintSlug && hintSlug !== callerProjectSlug) return false;
        }
        // Learned exclusion gates (populated by evolve Step 3d scope narrowing
        // from noiseContextHistory). Drop when caller lang/project appears in
        // the entry's exclusion list.
        if (Array.isArray(exp.scope?.lang_exclude) && callerLang) {
          const excludes = exp.scope.lang_exclude.map((x) => String(x).toLowerCase().trim());
          if (excludes.includes(callerLang) || excludes.includes(callerLangNorm)) return false;
        }
        if (Array.isArray(exp.scope?.project_exclude) && callerProjectSlug) {
          const excludes = exp.scope.project_exclude.map((x) => String(x).toLowerCase().trim());
          if (excludes.includes(callerProjectSlug)) return false;
        }
        // Lang gate. In STRICT collections (behavioral, selfqa) we require
        // an explicit lang scope: unscoped seeds in those collections are
        // legacy/cross-context bleed (1337/1442 behavioral seeds are C#,
        // unscoped seeds are statistically near-certain wrong_repo). In
        // permissive collections (principles) unscoped passes — they are
        // intentional cross-cutting principles.
        if (!exp.scope?.lang) {
          if (isStrict && callerLang) return false;
          return true;
        }
        return fileMatchesLang(exp.scope.lang);
      } catch { return true; }
    });
  }

  const suppressionContext = { queryProjectSlug, queryDomain, actionKind };

  // rerank → probationary T2 → prompt precision gate → action relevance gate →
  // noise suppression. A function so shadow mode can run the very same stages
  // under the beta ctx with logStages=false: no activity rows, no side effects.
  // Count the serving pass only. Never re-score payloads for telemetry or
  // include graph neighbours, confidence shadow candidates, or active recall.
  const preTool = !recallMode && _intercept.isActionKnownHook(toolName) ? {
    retrieved: t0.length + t1.length + t2.length, ranked: 0,
    wrong_repo: 0, wrong_language: 0, wrong_task: 0, noiseRemoved: 0,
    formatInput: 0, confidenceRejected: 0, scoreRejected: 0, formatted: 0,
    budgetRemoved: 0, budgeted: 0, sessionRemoved: 0,
  } : null;
  const observer = sampled ? candidateObserver(queryProjectSlug) : null;
  function rankAndGate(rankCtx, logStages, [tier0, tier1, tier2] = [t0, t1, t2]) {
    // Recall: preserve the RRF-fused order (hybridFuse already ranked); passive
    // hints use the penalty-weighted effective-score sort.
    const rankOpts = recallMode ? { preserveOrder: true } : (rankCtx ? { confidenceCtx: rankCtx } : {});
    let q0 = _utils.dedupePointsBySource(_scoring.rerankByQuality(applyScopeFilter(tier0, COLLECTIONS[0].name), queryDomain, queryProjectSlug, query, rankOpts), COLLECTIONS[0].name);
    let q1 = _utils.dedupePointsBySource(_scoring.rerankByQuality(applyScopeFilter(tier1, COLLECTIONS[1].name), queryDomain, queryProjectSlug, query, rankOpts), COLLECTIONS[1].name);
    // Probationary T2 selection keeps the legacy confidence in v1 (spec §3 B3).
    let q2 = _scoring.selectProbationaryT2Points(_utils.dedupePointsBySource(_scoring.rerankByQuality(applyScopeFilter(tier2, COLLECTIONS[2].name), queryDomain, queryProjectSlug, query, rankOpts), COLLECTIONS[2].name));

    let promptRemoved = 0;
    if (_intercept.isPromptHookPrecisionGate(toolName, sourceMeta)) {
      const g0 = _intercept.filterPromptHookPoints(q0, toolName, sourceMeta);
      const g1 = _intercept.filterPromptHookPoints(q1, toolName, sourceMeta);
      const g2 = _intercept.filterPromptHookPoints(q2, toolName, sourceMeta);
      q0 = g0.kept; q1 = g1.kept; q2 = g2.kept;
      promptRemoved = g0.removed.length + g1.removed.length + g2.removed.length;
    }

    // Pre-surface relevance gate (PreToolUse only). Drop learned-tier candidates
    // the post-hoc reconciler would mark wrong_repo/wrong_language/wrong_task so
    // they never surface and never count against precision. Principles (r0) stay
    // permissive — they are intentionally cross-cutting. See intercept.js
    // filterByActionRelevance for the evidence trail (precision 57% drag).
    if (_intercept.isActionKnownHook(toolName)) {
      const relMeta = { cwd: sourceMeta.cwd || filePath || '', project_slug: sourceMeta.project_slug };
      if (observer && logStages) relMeta.onRecovered = observer.count;
      const a1 = _intercept.filterByActionRelevance(q1, COLLECTIONS[1].name, toolName, toolInput, relMeta);
      const a2 = _intercept.filterByActionRelevance(q2, COLLECTIONS[2].name, toolName, toolInput, relMeta);
      if (preTool && logStages) {
        preTool.ranked = q0.length + q1.length + q2.length;
        for (const { reason } of [...a1.removed, ...a2.removed]) {
          if (reason === 'wrong_repo' || reason === 'wrong_language' || reason === 'wrong_task') preTool[reason]++;
        }
      }
      q1 = a1.kept; q2 = a2.kept;
      const relevanceRemoved = a1.removed.length + a2.removed.length;
      if (logStages && relevanceRemoved > 0) {
        _activity.activityLog({ op: 'relevance-gate', removed: relevanceRemoved, tool: toolName, project: filePath || null, ...sourceMeta });
      }
    }

    const s0 = _noise.filterNoiseSuppressedPoints(q0, suppressionContext);
    const s1 = _noise.filterNoiseSuppressedPoints(q1, suppressionContext);
    const s2 = _noise.filterNoiseSuppressedPoints(q2, suppressionContext);
    const noiseSuppressed = [...s0.suppressed, ...s1.suppressed, ...s2.suppressed];
    if (preTool && logStages) preTool.noiseRemoved = noiseSuppressed.length;
    if (logStages && noiseSuppressed.length > 0) {
      for (const [reason, count] of Object.entries(noiseSuppressed.reduce((acc, item) => { acc[item.reason] = (acc[item.reason] || 0) + 1; return acc; }, {}))) {
        _activity.activityLog({ op: 'noise-suppressed', reason, count, actionKind, tool: toolName, project: filePath || null, ...sourceMeta });
      }
    }
    return { r0: s0.kept, r1: s1.kept, r2: s2.kept, promptPrecisionRemoved: promptRemoved };
  }

  const ranked = rankAndGate(confidenceCtx, true);
  let r0 = ranked.r0, r1 = ranked.r1, r2 = ranked.r2;
  let promptPrecisionRemoved = ranked.promptPrecisionRemoved;

  // Sprint-2 item 3 — per-stance recall weighting. The debate opener tags recall
  // with the council stance/role; scale each collection's recall ranking score by
  // that stance's affinity so its favored collection floats up (and thus fills
  // more of the single combined budget below), while a weight of 0 deselects a
  // collection outright. Default/absent stance → [1,1,1] (strict no-op), so this
  // only ever fires for stance-tagged recall. COLLECTIONS order is [principles,
  // behavioral, selfqa]; the weight vector is aligned to it.
  if (recallMode) {
    const stanceW = _stance.weightsForStance(sourceMeta && (sourceMeta.stance || sourceMeta.role));
    if (stanceW.some((w) => w !== 1)) {
      const applyStanceW = (pts, w) => {
        if (w === 1) return pts;
        if (w === 0) return []; // explicit deselect — collection contributes nothing
        for (const p of pts) {
          p._effectiveScore = (p._effectiveScore ?? p.score ?? 0) * w;
          p._stanceWeight = w;
        }
        return pts;
      };
      r0 = applyStanceW(r0, stanceW[0]);
      r1 = applyStanceW(r1, stanceW[1]);
      r2 = applyStanceW(r2, stanceW[2]);
    }
  }

  // Keep full point identities through budget, dedup and LLM filtering. The
  // eight-character feedback handle in the rendered text is not unique.
  let pointByLine = new Map();
  const fmtOpts = {
    skipSearchScoreGate: recallMode, ...(confidenceCtx ? { confidenceCtx } : {}),
    onLine(line, point) {
      if (!point._graphEdge && !pointByLine.has(line)) pointByLine.set(line, point);
    },
  };
  // Recall casts a wide net and wants depth → larger display budget than the
  // tight passive-hint budget (which would drop whole entries).
  const budgetFor = (i) => (recallMode ? (COLLECTIONS[i].recallBudgetChars || COLLECTIONS[i].budgetChars) : COLLECTIONS[i].budgetChars);
  let lines, confidenceShadow, confidenceBaseline;
  if (recallMode) {
    // Active recall ranks by relevance ACROSS collections. A deliberate query
    // ("storyflow chapter pagination …") wants the most semantically-relevant
    // entries first, wherever they live. The passive per-leg order
    // (principles → behavioral → selfqa) otherwise buries high-cosine selfqa
    // matches beneath low-cosine generic behavioral/principle entries — verified
    // live: storyflow selfqa scored 0.61-0.63 but printed AFTER behavioral
    // entries at 0.43-0.53 because selfqa is the last leg. Merge, sort by the
    // raw-cosine display score (preserveOrder set _effectiveScore = p.score for
    // recall), then apply ONE combined budget so the strongest matches lead.
    const merged = [...r0, ...r1, ...r2].sort(
      (a, b) => (b._effectiveScore ?? b.score ?? 0) - (a._effectiveScore ?? a.score ?? 0),
    );
    // §3.2: float runbook entries (the procedure index) above same-relevance
    // atomic siblings — recallMode only, stable, so cosine order is otherwise
    // preserved. Passive hints never reach this branch.
    const ordered = _scoring.floatRunbooks(merged);
    const combinedBudget = budgetFor(0) + budgetFor(1) + budgetFor(2);
    const rejected = options.collectDisplayOrder && sourceMeta?.project_slug ? [] : null;
    const primaryOpts = rejected ? { ...fmtOpts, confidenceRejected: rejected } : fmtOpts;
    lines = _format.applyBudget(_format.formatPoints(ordered, primaryOpts), combinedBudget);
    if (rejected) {
      try {
        const v1 = renderRecallV1(ordered, combinedBudget, sourceMeta.project_slug,
          toolInput.command, rejected, pointByLine);
        if (options.serveConfidenceV1 === true) {
          confidenceBaseline = recallSummary(lines, pointByLine);
          lines = v1.lines;
          pointByLine = v1.identity;
        } else {
          confidenceShadow = recallSummary(v1.lines, v1.identity);
        }
      } catch {
        _logger.log('warn', 'recall_confidence_shadow_failed');
      }
    }
  } else {
    const primaryOpts = preTool ? { ...fmtOpts, preTool, onCandidate: observer?.onCandidate, onReject: observer?.count } : fmtOpts;
    lines = [r0, r1, r2].flatMap((points, i) => {
      const formatted = _format.formatPoints(points, primaryOpts);
      const kept = _format.applyBudget(formatted, budgetFor(i));
      if (preTool) {
        preTool.formatInput += points.length;
        preTool.formatted += formatted.length;
        preTool.budgetRemoved += formatted.length - kept.length;
        preTool.budgeted += kept.length;
      }
      return kept;
    });
  }

  // Shadow (spec §3 B4): legacy decided `lines` above. Run the same passive
  // ranking + formatting + budget under the beta ctx and record ONE aggregated
  // event with the shown-set difference. Compared before graph expansion, session
  // dedupe and the brain filter, which are the same for both and cost I/O or LLM
  // calls a logging-only run must not spend. Never affects the output.
  if (shadowCtx) {
    try {
      const shadow = rankAndGate(shadowCtx, false);
      const shadowFmt = { skipSearchScoreGate: false, confidenceCtx: shadowCtx };
      const shadowLines = [
        ..._format.applyBudget(_format.formatPoints(shadow.r0, shadowFmt), budgetFor(0)),
        ..._format.applyBudget(_format.formatPoints(shadow.r1, shadowFmt), budgetFor(1)),
        ..._format.applyBudget(_format.formatPoints(shadow.r2, shadowFmt), budgetFor(2)),
      ];
      const fullIdByShort = new Map();
      for (const p of [...r0, ...r1, ...r2, ...shadow.r0, ...shadow.r1, ...shadow.r2]) fullIdByShort.set(_session.shortPointId(p.id), String(p.id));
      const idsOf = (ls) => [...new Set(ls.map(line => line.match(/\[id:([^\s]+)\s+col:/)?.[1]).filter(Boolean))].map(id => fullIdByShort.get(id) || id);
      const legacyIds = idsOf(lines);
      const betaIds = idsOf(shadowLines);
      const onlyLegacy = legacyIds.filter(id => !betaIds.includes(id));
      const onlyBeta = betaIds.filter(id => !legacyIds.includes(id));
      _experiment.appendExperimentEvent({
        event: 'confidence-shadow', sourceSession: experiment.sessionId, interceptId, tool: toolName,
        legacyShown: legacyIds.length, betaShown: betaIds.length,
        onlyLegacyCount: onlyLegacy.length, onlyBetaCount: onlyBeta.length,
        onlyLegacy: onlyLegacy.slice(0, 5), onlyBeta: onlyBeta.slice(0, 5),
        runtime: experiment.runtime,
      });
    } catch (err) {
      _logger.log('warn', 'confidence_shadow_failed', { tool: toolName, error: _logger.serializeError(err) });
    }
  }

  // Graph-expanded lines never enter surfacedIds; the exposure event lists them
  // separately so the analyzer can count what the agent actually saw.
  const graphLineIds = [];
  try {
    const allIds = [...r0, ...r1, ...r2].map(p => p.id).filter(Boolean);
    const seenIds = new Set(allIds);
    for (const rid of allIds) {
      const edges = _graph.getEdgesForId(rid);
      for (const edge of edges) {
        const targetId = edge.source === rid ? edge.target : edge.source;
        if (seenIds.has(targetId)) continue;
        seenIds.add(targetId);
        for (const coll of COLLECTIONS) {
          const found = await _qdrant.fetchPointById(coll.name, targetId);
          if (found) {
            const graphPoint = { ...found, score: (found.score || 0.5) * edge.weight * 0.8, _collection: coll.name, _graphEdge: edge.type };
            const scopedGraphPoints = strictProject ? applyScopeFilter([graphPoint], coll.name) : [graphPoint];
            const graphGate = _intercept.filterPromptHookPoints(scopedGraphPoints, toolName, sourceMeta);
            promptPrecisionRemoved += graphGate.removed.length;
            lines.push(..._format.applyBudget(_format.formatPoints(graphGate.kept, fmtOpts), 600));
            for (const gp of graphGate.kept) graphLineIds.push(String(gp.id));
            break;
          }
        }
      }
    }
  } catch { /* never block intercept on graph failures */ }

  if (!recallMode && lines.length) {
    const before = lines.length;
    lines = _session.unseenLines(lines, pointByLine, sourceMeta);
    if (preTool) preTool.sessionRemoved += before - lines.length;
  }

  // Passive-hint precision gate — deliberately NOT run for active recall, for the
  // same reason session-dedup is skipped above: these are noise controls for an
  // UNSOLICITED hint, and recall is a deliberate query. The filter's prompt asks
  // which hints help "avoid a mistake for THIS action"; a recall is a question,
  // not an action. Measured on the VPS once it was un-broken: it fired on 8/8
  // recalls (recallMode bypasses the score floor, so there are always lines to
  // burn a call on), cost p50 ~2.5s — recall p50 1508ms → 4203ms — and removed 0
  // hints in 8/8. Passive intercepts, by contrast, mostly produce 0 lines (the
  // score floor drops them), so the gate is nearly free where it belongs.
  if (!hookRealtimeFastPath && !recallMode && lines.length > 0 && _config.getConfig().brainFilter !== false) {
    try {
      // buildQuery() decorates and truncates the action ("[tool:Bash] running
      // command …"); judge relevance against what the agent is really about to run.
      const rawAction = String(toolInput?.command || toolInput?.file_path || query);
      const brainQuery = rawAction.length > query.length ? rawAction.slice(0, 300) : query;
      const kept = await _brainllm.brainRelevanceFilter(brainQuery, lines, signal, queryProjectSlug);
      if (kept !== null) {
        const removed = lines.length - kept.length;
        lines.length = 0; lines.push(...kept);
        if (removed > 0) _activity.activityLog({ op: 'brain-filter', removed, kept: kept.length, ...sourceMeta });
      }
    } catch (err) {
      // Fail-open: a broken filter must never cost the agent its hints. But never
      // SILENTLY — the bare catch that used to be here swallowed a ReferenceError
      // that disabled this filter outright for ~8 weeks (3ba9b33).
      _logger.log('warn', 'brain_filter_failed', {
        tool: toolName,
        lines: lines.length,
        error: _logger.serializeError(err),
      });
    }
  }

  if (lines.length > 1) {
    const uniqueLines = _session.dedupeSuggestionLines(lines);
    if (uniqueLines.length !== lines.length) {
      _activity.activityLog({ op: 'suggestion-dedup', removed: lines.length - uniqueLines.length, kept: uniqueLines.length, ...sourceMeta });
      lines.length = 0; lines.push(...uniqueLines);
    }
  }

  if (!recallMode && lines.length) {
    const before = lines.length;
    lines = _session.unseenLines(lines, pointByLine, sourceMeta, true);
    if (preTool) preTool.sessionRemoved += before - lines.length;
  }
  const shownIds = new Set(lines.map(line => line.match(/\[id:([^\s]+)\s+col:/)).map(match => match?.[1] || null).filter(Boolean));
  const shownKeys = new Set(lines.map(line => _utils.pointSourceKey(pointByLine.get(line))).filter(Boolean));
  // Preserve the public surfacedIds order, independent of the rendering order.
  const surfaced = _utils.dedupePointsBySource([...r0, ...r1, ...r2])
    .filter(p => shownKeys.has(_utils.pointSourceKey(p)));
  const shownSurfacedMeta = surfaced.map(p => {
    try {
      const exp = JSON.parse(p.payload?.json || '{}');
      const superseded = _graph.getEdgesForId(p.id).some(edge => edge.type === 'supersedes' && edge.target === p.id);
      return { collection: p._collection, id: p.id, solution: exp.solution || null, domain: exp.domain || null, projectSlug: exp._projectSlug || null, scope: exp.scope || null, createdAt: exp.createdAt || null, lastHitAt: exp.lastHitAt || null, hitCount: exp.hitCount || 0, ignoreCount: exp.ignoreCount || 0, superseded };
    } catch { return { collection: p._collection, id: p.id, solution: null }; }
  });
  for (const p of surfaced) {
    _hittrack.recordSurface(p._collection, p.id).catch(err => {
      _logger.log('warn', 'record_surface_failed', { id: p.id, error: _logger.serializeError(err) });
    });
  }

  let projectShadow;
  if (projectProbe) {
    const { status, searchMs, pools } = await projectProbe;
    projectShadow = { status, searchMs };
    if (status === 'ok') {
      try {
        const started = Date.now();
        const depths = [8, 16, 32].map(k => {
          const tiers = pools.map(pool => pool.slice(0, k).filter(point => matchesProject(point, queryProjectSlug)));
          const { r1: first, r2: second } = rankAndGate(confidenceCtx, false, [[], tiers[0], tiers[1]]);
          const eligible = new Set(), above = new Set();
          _format.formatPoints([...first, ...second], {
            confidenceCtx,
            onCandidate(point) { eligible.add(_utils.pointSourceKey(point)); },
            onLine(line, point) { above.add(_utils.pointSourceKey(point)); },
          });
          const added = keys => [...keys].filter(key => !observer.keys.has(key)).length;
          return { k, retrieved: tiers[0].length + tiers[1].length, eligible: eligible.size,
            added: added(eligible), aboveFloor: above.size, addedAboveFloor: added(above) };
        });
        projectShadow = { status, searchMs, depths, rankMs: Date.now() - started };
      } catch { projectShadow = { status: 'invalid', searchMs }; }
    }
  }
  _activity.activityLog({
    op: 'intercept', stage: 'search_done', tool: toolName, query: query.slice(0, 120),
    ...(projectShadow ? { projectShadow } : {}),
    ...(observer ? { preToolSample: observer.snapshot(lines, pointByLine) } : {}),
    ...(preTool ? {
      preTool,
      ...(typeof options?.toolUseId === 'string' && options.toolUseId.trim() ? { toolUseId: options.toolUseId } : {}),
      hookEvent: options?.hookEvent || 'PreToolUse',
      ..._toolOutcome.preToolIdentity(sourceMeta, options),
      callScope: _toolOutcome.callScope(_config.getExpUser()),
      inputHash: _toolOutcome.inputHash(toolName, toolInput),
    } : {}),
    scores: [...r0, ...r1, ...r2].map(p => p._effectiveScore ?? p.score).sort((a, b) => b - a).slice(0, 3),
    result: lines.length > 0 ? 'suggestion' : null, hasResult: lines.length > 0,
    surfacedCount: shownSurfacedMeta.length, surfaced: shownSurfacedMeta.slice(0, 8).map(s => ({ collection: s.collection, pointId: String(s.id || '').slice(0, 8) })),
    ...(promptPrecisionRemoved > 0 ? { promptPrecisionRemoved, promptMinScore: _intercept.promptHookScoreThreshold() } : {}),
    project: _utils.extractProjectPath(toolInput),
    ...(routeResult ? { route: routeResult.tier, routeModel: routeResult.model, routeSource: routeResult.source } : {}),
    ...sourceMeta,
  });

  let suggestions = null;
  if (lines.length > 0) {
    suggestions = lines.join('\n---\n');
    suggestions += '\n───\nFeedback reasons: wrong_repo | wrong_language | wrong_task | stale_rule — or verdict:"IGNORED" if you chose to skip.';
  }

  // Exposure: one event per intercept of a session in an experiment (holdout
  // treatment, or any non-legacy confidence model), with the FULL ids the agent
  // was shown (op:'intercept'.surfaced is capped at 8 and truncated to 8 chars).
  let experimentMarker = null;
  if (experiment && experiment.sessionId) {
    const shown = shownSurfacedMeta.map(s => String(s.id));
    const shownSet = new Set(shown);
    const graphShown = [...new Set(graphLineIds)].filter(id => !shownSet.has(id) && shownIds.has(_session.shortPointId(id)));
    _experiment.logExposure({
      sessionId: experiment.sessionId, interceptId, tool: toolName,
      toolUseId: options && options.toolUseId, hookEvent: options && options.hookEvent,
      shown, graphShown, runtime: experiment.runtime, arm: holdout ? holdout.arm : null,
      extra: model && model.mode !== 'legacy' ? { model: model.arm, confidenceMode: model.mode } : undefined,
    });
    // The marker only carries what a caller can act on: the holdout arm (hooks
    // skip their nudges for control) and an assigned ab model arm.
    if (holdout || (model && model.assigned)) {
      experimentMarker = {
        ...(holdout ? _experiment.holdoutMarker(holdout) : {}),
        ...(model && model.assigned ? { model: model.arm } : {}),
        interceptId,
      };
    }
  }
  /**
   * @type {{
   *   suggestions: string | null, surfacedIds: typeof shownSurfacedMeta,
   *   route: typeof routeResult | null, experiment?: typeof experimentMarker,
   *   confidenceShadow?: ReturnType<typeof recallSummary>,
   *   confidenceBaseline?: ReturnType<typeof recallSummary>,
   *   displayedPrimary?: ReturnType<typeof recallSummary>['top5']
   * }}
   */
  const result = { suggestions, surfacedIds: shownSurfacedMeta, route: routeResult || null, ...(experimentMarker ? { experiment: experimentMarker } : {}) };
  if (recallMode && options.collectDisplayOrder) {
    if (confidenceShadow) result.confidenceShadow = confidenceShadow;
    if (confidenceBaseline) result.confidenceBaseline = confidenceBaseline;
    // The public surfacedIds array is grouped by collection. Measure rank on
    // the final rendered primary lines instead, without parsing short IDs.
    result.displayedPrimary = lines.flatMap(line => {
      const point = pointByLine.get(line);
      return point ? [{ collection: point._collection, id: point.id }] : [];
    });
  }
  return result;
}

async function intercept(toolName, toolInput, signal, meta) {
  const result = await interceptWithMeta(toolName, toolInput, signal, meta);
  return result ? result.suggestions : null;
}

// --- Exports ---
/**
 * Gate-free hybrid retrieval for a single collection — the building block behind
 * /api/search's hybrid mode. Runs the dense-vector leg (cosine) AND a lexical leg
 * (native BM25 sparse when the collection is sparse-migrated, else boolean
 * MatchText), then fuses them with Reciprocal Rank Fusion — the SAME fusion the
 * recall path applies internally (see the recallMode block above). No scope/score
 * gates: /api/search is a deliberate, raw query like /api/recall, so the server
 * keeps cosine order for vector-origin hits and lets lexical-only hits in.
 *
 * Fail-open by design: the underlying qdrant search functions already swallow +
 * log their own errors and return [], and any unexpected throw here returns the
 * dense leg untouched — hybrid can never regress dense-only behaviour.
 *
 * @param {string} collection
 * @param {string} queryText  raw query text (drives the lexical/sparse leg)
 * @param {number[]} vector   dense embedding of queryText (drives the cosine leg)
 * @param {number} topK
 * @param {AbortSignal} [signal]
 * @param {object} [extraFilter]
 * @returns {Promise<Array>} points in fused rank order, each with a display `score`
 */
async function searchCollectionHybrid(collection, queryText, vector, topK, signal, extraFilter) {
  const dense = await _qdrant.searchCollection(collection, vector, topK, signal, extraFilter);
  let lexical = [];
  let preranked = false;
  try {
    const sparse = await _qdrant.searchCollectionSparse(collection, queryText, topK, signal, extraFilter);
    if (sparse && sparse.length > 0) {
      lexical = sparse;
      preranked = true; // native BM25 — already scored + ordered by Qdrant
    } else {
      lexical = await _qdrant.searchCollectionLexical(collection, queryText, topK, signal, extraFilter);
      preranked = false; // boolean MatchText — app-side ranked by hybridFuse
    }
  } catch (err) {
    console.error(`[experience-core] searchCollectionHybrid lexical leg failed for ${collection}: ${err?.message || err}`);
    return dense; // fail-open — the dense leg already resolved
  }
  if (!lexical || lexical.length === 0) return dense; // nothing to fuse
  try {
    // hybridFuse merges up to dense.length + lexical.length unique points. Slice
    // back to topK so the hybrid variant honours the same ≤topK contract as the
    // dense-only searchCollection — the fused list is RRF-ordered, so the top
    // topK are the best fused hits. (Without this, /api/search would return up
    // to 2×limit results — a broken limit contract AND a token-thrift regression.)
    const fused = _fusion.hybridFuse(dense, lexical, queryText, { preranked });
    return fused.slice(0, topK);
  } catch (err) {
    console.error(`[experience-core] searchCollectionHybrid fuse failed for ${collection}: ${err?.message || err}`);
    return dense;
  }
}

module.exports = {
  intercept,
  interceptWithMeta,
  searchCollectionHybrid,
  recordFeedback: _hittrack.recordFeedback,
  recordJudgeFeedback: _hittrack.recordJudgeFeedback,
  classifyViaBrain: _router.classifyViaBrain,
  extractFromSession: _intercept.extractFromSession,
  recordHit: _hittrack.recordHit,
  recordSurface: _hittrack.recordSurface,
  recordHoldoutOutcome: _hittrack.recordHoldoutOutcome,
  incrementIgnoreCount: _hittrack.incrementIgnoreCount,
  syncToQdrant: _qdrant.syncToQdrant,
  evolve: _evolution.evolve,
  getEmbeddingRaw: _embedding.getEmbeddingRaw,
  searchCollection: _qdrant.searchCollection,
  buildProjectBrief: _brief.buildProjectBrief,
  deleteEntry: _qdrant.deleteEntry,
  createEdge: _graph.createEdge,
  getEdgesForId: _graph.getEdgesForId,
  getEdgesOfType: _graph.getEdgesOfType,
  EDGE_COLLECTION,
  sharePrinciple: _evolution.sharePrinciple,
  importPrinciple: _evolution.importPrinciple,
  EXP_USER,
  extractProjectSlug: _utils.extractProjectSlug,
  migrateQdrantUserTags: _evolution.migrateQdrantUserTags,
  routeTask: _router.routeTask,
  routeModel: _router.routeModel,
  routeFeedback: _router.routeFeedback,
  routeHistory: _router.routeHistory,
  _updatePointPayload: _qdrant.updatePointPayload,
  _applyHitUpdate: _hittrack.applyHitUpdate,
  _applySurfaceUpdate: _hittrack.applySurfaceUpdate,
  _applyHoldoutOutcome: _hittrack.recordHoldoutOutcomeOnData,
  _activityLog: _activity.activityLog,
  _callScope: () => _toolOutcome.callScope(_config.getExpUser()),
  _detectContext: _utils.detectContext,
  _buildQuery: _utils.buildQuery,
  _computeEffectiveScore: _scoring.computeEffectiveScore,
  _computeEffectiveConfidence: _scoring.computeEffectiveConfidence,
  _rerankByQuality: _scoring.rerankByQuality,
  _formatPoints: _format.formatPoints,
  _isProbationaryT2Candidate: _scoring.isProbationaryT2Candidate,
  _selectProbationaryT2Points: _scoring.selectProbationaryT2Points,
  _isHookRealtimeFastPath: _intercept.isHookRealtimeFastPath,
  _isPromptHookPrecisionGate: _intercept.isPromptHookPrecisionGate,
  _filterPromptHookPoints: _intercept.filterPromptHookPoints,
  _storeExperiencePayload: (qa, domain, projectSlug) => _format.buildStorePayload(require('crypto').randomUUID(), qa, domain || null, projectSlug || null),
  _extractProjectSlug: _utils.extractProjectSlug,
  _buildStorePayload: _format.buildStorePayload,
  _recordHitUpdatesFields: _hittrack.applyHitUpdate,
  _recordSurfaceUpdatesFields: _hittrack.applySurfaceUpdate,
  _applyOrganicSupportUpdate: _evolution.applyOrganicSupportUpdate,
  _isOrganicSupportCandidate: _evolution.isOrganicSupportCandidate,
  _trackSuggestions: _session.trackSuggestions,
  _sessionUniqueCount: _session.sessionUniqueCount,
  _incrementIgnoreCountData: _session.incrementIgnoreCountData,
  _incrementUnusedData: _session.incrementUnusedData,
  _applyNoiseDispositionData: _hittrack.applyNoiseDispositionData,
  _shouldSuppressForNoise: _noise.shouldSuppressForNoise,
  _filterNoiseSuppressedPoints: _noise.filterNoiseSuppressedPoints,
  _reconcilePendingHints: _intercept.reconcilePendingHints,
  _reconcileStalePromptSuggestions: _intercept.reconcileStalePromptSuggestions,
  _assessHintUsage: _intercept.assessHintUsage,
  _stashSurfacedHints: _intercept.stashSurfacedHints,
  _detectTranscriptDomain: _context.detectTranscriptDomain,
  _detectNaturalLang: _context.detectNaturalLang,
  _callBrainWithFallback: _brainllm.callBrainWithFallback,
  _isReadOnlyCommand: _intercept.isReadOnlyCommand,
  _brainRelevanceFilter: _brainllm.brainRelevanceFilter,
  _extractProjectPath: _utils.extractProjectPath,
  _extractPathFromCommand: _intercept.extractPathFromCommand,
  _detectRuntime: _utils.detectRuntime,
  _resolveRuntimeFromSourceMeta: _utils.resolveRuntimeFromSourceMeta,
  _isRouterEnabled: _router.isRouterEnabled,
  _assessExtractedQaQuality: _context.assessExtractedQaQuality,
  _normalizeExtractText: _context.normalizeExtractText,
  _detectMistakes: _context.detectMistakes,
  _shouldPromoteBehavioralToPrinciple: _evolution.shouldPromoteBehavioralToPrinciple,
  _buildPrincipleText: _format.buildPrincipleText,
  _getValidatedHitCount: _hittrack.getValidatedHitCount,
  syncIDEBuffers: require('./src/sync-utils').syncIDEBuffers,
  readBufferOrDisk: require('./src/sync-utils').readBufferOrDisk,
};
