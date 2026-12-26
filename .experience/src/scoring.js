/**
 * scoring.js — Anti-noise scoring, confidence aging, probationary T2.
 * Extracted verbatim from experience-core.js. Zero npm dependencies.
 */
'use strict';

const { getValidatedHitCount } = require('./utils');
const _config = require('./config');
const { getMinConfidence } = _config;
const _bayes = require('./bayes');
const _betaEvidence = require('./beta-evidence');

const SELFQA_COLLECTION = 'experience-selfqa';
const PROBATIONARY_T2_RAW_SCORE_THRESHOLD = 0.60;
const PROBATIONARY_T2_SURFACE_LIMIT = 5;
const SEEDED_BEHAVIORAL_TO_PRINCIPLE_HIT_THRESHOLD = 5;

// hitBoost cap: organic entries with many hits previously got unbounded boost
// (log2(1+100)*0.08 ≈ +0.53), letting a 0.45-cosine old entry beat a 0.85-cosine
// fresh seed. Cap so cosine remains the primary signal and hits a tiebreaker.
const HIT_BOOST_MAX = 0.12;

function isSeedEntry(data) {
  if (typeof data?.createdFrom !== 'string') return false;
  // evolution-abstraction entries are synthesized from clustering experience —
  // treat them as seeds so their confidence isn't discounted by lack of initial hits.
  return data.createdFrom.startsWith('seed-') || data.createdFrom === 'evolution-abstraction';
}

// --- Anti-Noise Scoring (Phase 103) ---

function computeEffectiveConfidence(data) {
  const base = data.confidence || 0.5;
  const hits = data.hitCount || 0;
  // Seeds come from authoritative org/common docs; their confidence shouldn't
  // be discounted for lack of accumulated runtime hits. Without this bypass,
  // a 0.7-base seed with 0 hits → 0.7 * 0.7 = 0.49 and gets filtered below
  // minConfidence at display time, even when retrieval is otherwise perfect.
  if (isSeedEntry(data)) return base;
  // Bootstrap grace: entries that were never surfaced (surfaceCount=0) should
  // not be penalized for lack of hits — they never had a chance to be validated.
  // Without this, the circular death spiral kills entries: no surface -> no hits
  // -> ageFactor 0.7 -> effConf drops below minConfidence -> never surfaces.
  const surfaceCount = data.surfaceCount || 0;
  if (surfaceCount <= 3 && hits <= surfaceCount) return Math.max(base, 0.50 + Math.min(0.20, hits * 0.05));
  // Clean-but-unvalidated grace: a hitless entry that has never drawn a
  // negative signal (no ignores / irrelevant / noise reports) is starved,
  // not bad. Absence of a FOLLOWED verdict usually means the agent silently
  // proceeded, not that the hint was wrong; decaying it below base kills it
  // during verdict-pipeline warm-up before it gets a fair trial. Negatively-
  // signalled entries still decay via the ageFactor path below. Zombies are
  // retired by evolve Step 4 (90d age + hitCount=0 archive).
  const negativeSignal = (data.ignoreCount || 0) + (data.irrelevantCount || 0)
    + Object.values(data.noiseReasonCounts || {}).reduce((a, c) => a + (Number(c) || 0), 0);
  if (hits === 0 && negativeSignal === 0) return base;
  // Graded negative penalty (durable death-spiral guard, 2026-06-10): the old
  // flat `hits===0 -> base*0.7` cliff let a SINGLE stale ignore — frequently
  // earned under bad surfacing context, not bad content — permanently drop a
  // 0.5–0.7 base entry below minConfidence, collapsing the surfacing corpus
  // (measured: 170/263 selfqa entries "killed-innocent" with one ignore each).
  // Scale the penalty by the negative RATE over the entry's surface exposure
  // instead: a lone ignore among many surfaces barely dents it, while a high
  // negative rate still decays it. Self-correcting — a re-surfaced entry that
  // keeps drawing negatives re-suppresses legitimately as neg approaches its
  // exposure. negRate=1 reproduces the old base*0.7 cliff.
  if (hits === 0) {
    const exposure = Math.max(surfaceCount, negativeSignal, 1);
    const negRate = Math.min(1, negativeSignal / exposure);
    return base * (1 - 0.30 * negRate);
  }
  const ageFactor = Math.min(1.0, 0.7 + (hits * 0.06));
  return base * ageFactor;
}

// --- Bayesian confidence (spec §3 B2-B4) ---------------------------------------
//
// betaConfidence is a SEPARATE function, not a mode of computeEffectiveConfidence:
// making the legacy function mode-aware would leak the model into evolve's
// demotion (evolution.js Step 3), recall, the brief and the tools that copy the
// formula. Only the passive path is handed a beta ctx; everything else calls
// computeEffectiveConfidence exactly as before.

// Hard floor kept in beta mode: narrow-scope's `demote` multiplies confidence by
// 0.3, and a legacy value this low is a kill decision, not missing evidence.
const LEGACY_HARD_FLOOR = 0.2;

function isNarrowScopeDemoted(data) {
  return typeof data?.demoteReason === 'string' && data.demoteReason.startsWith('narrow-scope');
}

function utcDateOf(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Resolve the per-intercept confidence ctx ONCE (config reads, UTC date), so every
 * gate and rank call in one intercept sees the same thresholds and the same day.
 * model: 'beta' | 'legacy'. A null ctx (or model 'legacy') is the legacy path.
 */
function buildConfidenceCtx({ model = 'beta', sessionId = null, recallMode = false, nowMs = Date.now() } = {}) {
  return {
    model,
    recallMode: !!recallMode,
    sessionId: sessionId ? String(sessionId) : null,
    utcDate: utcDateOf(nowMs),
    minConfidence: getMinConfidence(),
    betaMinConfidence: _config.getBetaMinConfidence(),
    minEvidence: _config.getBetaMinEvidence(),
    priorMeans: _config.getBetaPriorMeans(),
    priorStrength: _config.getBetaPriorStrength(),
  };
}

/**
 * Confidence decision for one entry.
 *   legacy (no ctx, model !== 'beta', or recall): computeEffectiveConfidence vs
 *     minConfidence — the exact legacy predicate;
 *   beta, pos + neg < minEvidence: the legacy decision AND value (low-evidence
 *     pass-through: a new entry neither sails through nor dies on one verdict);
 *   beta, legacy value < 0.2 or narrow-scope demoted: hard fail;
 *   beta otherwise: pass iff theta >= betaMinConfidence, where theta is the Beta
 *     posterior quantile at u = hash(session|point|UTC day). Deterministic (every
 *     hook process agrees) and monotone in evidence; a session crossing UTC
 *     midnight may flip. No session id → theta = posterior mean. The rank value
 *     is the posterior mean.
 * @returns {{pass: boolean, value: number, mode: string, theta?: number, mean?: number}}
 */
function betaConfidence(data, ctx, pointId = null) {
  const legacyValue = computeEffectiveConfidence(data);
  const minConfidence = ctx && ctx.minConfidence !== undefined ? ctx.minConfidence : getMinConfidence();
  // !(v < min), the format.js form: identical to v >= min for any numeric min.
  const legacyPass = !(legacyValue < minConfidence);
  if (!ctx || ctx.model !== 'beta' || ctx.recallMode) return { pass: legacyPass, value: legacyValue, mode: 'legacy' };
  const ev = _betaEvidence.readBetaEvidence(data);
  if (ev.pos + ev.neg < ctx.minEvidence) return { pass: legacyPass, value: legacyValue, mode: 'legacy-low-evidence' };
  if (legacyValue < LEGACY_HARD_FLOOR || isNarrowScopeDemoted(data)) return { pass: false, value: legacyValue, mode: 'hard-gate' };
  const { mu, k } = _betaEvidence.priorFor(data, ctx.priorMeans, ctx.priorStrength);
  const { a, b } = _bayes.posterior({ mu, k, pos: ev.pos, neg: ev.neg });
  const mean = _bayes.posteriorMean(a, b);
  const theta = ctx.sessionId && pointId !== null && pointId !== undefined
    ? _bayes.betaQuantile(_bayes.unitHash(`${ctx.sessionId}|${pointId}|${ctx.utcDate}`), a, b)
    : mean;
  return { pass: theta >= ctx.betaMinConfidence, value: mean, mode: 'beta', theta, mean };
}

/**
 * THE confidence predicate of the passive path — formatPoints and the surfaced
 * filter (which feeds recordSurface) used to carry two copies of it. Only this
 * predicate is unified; the other gates stay where they are.
 * @returns {{pass: boolean, value: number | null, mode: string, theta?: number, mean?: number}}
 */
function confidenceGateDecision(point, data, ctx) {
  if (point && point._probationaryT2) return { pass: true, value: null, mode: 'probationary' };
  const baseline = betaConfidence(data, ctx, point ? point.id : null);
  if (!baseline.pass && ctx?.model === 'active-shadow-v1' && ctx.recallMode === true &&
      eligibleForRecallShadow(point, data, ctx)) {
    return { pass: true, value: data.confidence, mode: ctx.model };
  }
  return baseline;
}

// Counterfactual for deliberate queries only. A first validated hit can lower a
// clean entry below the display floor (0.54 * 0.76). Test retaining its original
// confidence, never lowering the configured floor or changing the stored entry.
function eligibleForRecallShadow(point, data, ctx) {
  // Evolution moves a confirmed lesson into T1. Keep its existing owner-only
  // eligibility without making ordinary behavioral entries eligible.
  const promoted = point?._collection === 'experience-behavioral' && data?.tier === 1 &&
    data.createdFrom === 'session-extractor' && data.provenance?.kind === 'seed-support' &&
    data.provenance.source === data.createdFrom && typeof data.promotedAt === 'string' &&
    Number.isFinite(Date.parse(data.promotedAt)) && data.validatedCount >= 2 && data.hitCount >= 2 &&
    point.payload?.scope_project_slug === ctx.project && data.scope?.project_slug === ctx.project;
  if ((!promoted && point?._collection !== SELFQA_COLLECTION) || point._graphEdge || !data?.solution ||
      data.superseded || data.demoteReason || !Number.isFinite(data.confidence) ||
      data.confidence > 1 || data.confidence < (ctx.minConfidence ?? getMinConfidence()) ||
      !Number.isSafeInteger(data.hitCount) || data.hitCount < 1 ||
      !Number.isSafeInteger(data.validatedCount) || data.validatedCount < 1 ||
      hasProbationaryT2Debt(data) || data.unusedCount > 0 || data.betaEvidence?.neg > 0) return false;

  const norm = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  const project = norm(ctx.project);
  const tags = [data.scope?.project_slug, data.scope?.projectSlug, data._projectSlug,
    point.payload?.scope_project_slug].filter(v => v != null);
  if (!project || ['any', 'all', '*', 'unknown'].includes(project) ||
      !tags.length || tags.some(tag => norm(tag) !== project)) return false;
  const excluded = data.scope?.project_exclude;
  if (excluded != null && (!Array.isArray(excluded) || excluded.some(v => norm(v) === project))) return false;

  if (!point._lexicalOnly) {
    if (!Number.isFinite(point.score) || point.score < 0.50) return false;
    if (point.score >= PROBATIONARY_T2_RAW_SCORE_THRESHOLD) return true;
  }
  // Lexical-only scores are synthetic. Require corroborating whole words in
  // the lesson itself, excluding project tokens and repeated query words.
  const words = s => norm(s).match(/[\p{L}\p{N}_]{4,}/gu) || [];
  const omit = new Set(words(project));
  const terms = new Set(words(ctx.query).filter(t => !omit.has(t)));
  if (terms.size < 2) return false;
  const content = new Set([...words(data.trigger), ...words(data.solution)]);
  const shared = [...terms].filter(t => content.has(t));
  // Dense retrieval can also return a strong exact text match. Require
  // substantial query coverage in addition to the owner and evidence checks.
  if (!point._lexicalOnly) {
    return shared.length >= 4 && shared.length / terms.size >= 0.70 &&
      shared.filter(t => t.length >= 6).length >= 2;
  }
  return shared.length >= 2 && shared.some(t => t.length >= 6);
}

function passesConfidenceGate(point, data, ctx) {
  return confidenceGateDecision(point, data, ctx).pass;
}

function computeEffectiveScore(point, data, queryDomain, queryProjectSlug, queryText = '', confidenceCtx = null) {
  const cosine = point.score || 0;
  // Seeds never accumulate runtime hits, so granting them hitBoost (or letting
  // organic boost grow unbounded) inverts the intended ordering: a stale
  // 100-hit organic with 0.45 cosine should never edge out a 0-hit seed of
  // 0.85 cosine. Cap organic, zero for seeds.
  const hitBoost = isSeedEntry(data)
    ? 0
    : Math.min(HIT_BOOST_MAX, Math.log2(1 + (data.hitCount || 0)) * 0.08);
  const normalizedQuery = String(queryText || '').toLowerCase();
  const daysSinceHit = data.lastHitAt
    ? (Date.now() - new Date(data.lastHitAt).getTime()) / 86400000
    : 0;
  const recencyPenalty = daysSinceHit > 30
    ? Math.min(0.15, (daysSinceHit - 30) / 335 * 0.15)
    : 0;
  const ignorePenalty = Math.min(0.30, (data.ignoreCount || 0) * 0.05);
  const irrelevantPenalty = Math.min(0.24, (data.irrelevantCount || 0) * 0.04);
  const unusedPenalty = Math.min(0.18, (data.unusedCount || 0) * 0.03);
  const noiseReasonCounts = data.noiseReasonCounts || {};
  const noiseReasonPenalty = Math.min(
    0.18,
    ((noiseReasonCounts.wrong_repo || 0) * 0.05)
      + ((noiseReasonCounts.wrong_language || 0) * 0.04)
      + ((noiseReasonCounts.wrong_task || 0) * 0.03)
      + ((noiseReasonCounts.stale_rule || 0) * 0.06)
  );
  // P3: Heavier domain penalty (was 0.08/0.03, now 0.20/0.05)
  const domainPenalty = (queryDomain && data.domain && queryDomain !== data.domain) ? 0.20
    : (queryDomain && !data.domain) ? 0.05 : 0;
  // P0: Project-aware penalty — cross-project suggestions heavily penalized
  // v2: bypass penalty when scope.lang='all' (universal behavioral rules should surface everywhere)
  let projectPenalty = 0;
  // Seeds originate from org docs, not project files — '_projectSlug missing'
  // is by design, not unknown origin. Cross-repo leakage is already prevented
  // by the Qdrant pre-filter on scope_org plus applyScopeFilter's fail-closed
  // org gate (experience-core.js applyScopeFilter); double-charging seeds via
  // projectPenalty filtered them out of every foreign-repo query.
  if (queryProjectSlug && !isSeedEntry(data)) {
    const scopeLang = data.scope?.lang;
    const principleLike = !!data.principle || data.createdFrom === 'evolution-abstraction' || getValidatedHitCount(data) >= SEEDED_BEHAVIORAL_TO_PRINCIPLE_HIT_THRESHOLD;
    if (scopeLang === 'all') {
      projectPenalty = 0; // Universal rules surface everywhere
    } else if (!data._projectSlug) {
      // No project slug on entry — apply heavier penalty (unknown origin)
      projectPenalty = principleLike ? 0.10 : 0.35;
    } else if (queryProjectSlug !== data._projectSlug) {
      // Cross-project — near-elimination penalty for non-principles
      projectPenalty = principleLike ? 0.22 : 0.85;
    }
  }
  // Phase 108: temporal boost/penalty from confirmedAt trace
  let temporalAdj = 0;
  const confirmed = Array.isArray(data.confirmedAt) ? data.confirmedAt : [];
  if (confirmed.length > 0) {
    const mostRecent = new Date(confirmed[confirmed.length - 1]).getTime();
    const daysSinceConfirm = (Date.now() - mostRecent) / 86400000;
    if (daysSinceConfirm <= 7) temporalAdj = 0.05;       // recently confirmed — boost
    else if (daysSinceConfirm > 60) temporalAdj = -0.08;  // stale — penalty
  }
  let conditionAdj = 0;
  const conditions = data.conditions;
  if (conditions && typeof conditions === 'object' && !Array.isArray(conditions)) {
    // Structured conditions: {toolMatch, commandMatch, filePattern, errorMatch, codePattern}
    let matched = 0;
    let total = 0;
    if (Array.isArray(conditions.toolMatch)) {
      total += conditions.toolMatch.length;
      // Extract actual tool name from query prefix "[tool:Edit]" or "[Edit]"
      const toolNameMatch = normalizedQuery.match(/\[(?:tool:)?([a-z_]+)\]/i);
      const actualTool = toolNameMatch ? toolNameMatch[1].toLowerCase() : '';
      matched += conditions.toolMatch.filter(t => {
        const ct = String(t).toLowerCase();
        // Exact tool name match (not substring of semantic text)
        return actualTool === ct || actualTool.includes(ct);
      }).length;
    }
    if (Array.isArray(conditions.commandMatch)) {
      total += conditions.commandMatch.length;
      matched += conditions.commandMatch.filter(c => normalizedQuery.includes(String(c).toLowerCase())).length;
    }
    if (Array.isArray(conditions.errorMatch)) {
      total += conditions.errorMatch.length;
      matched += conditions.errorMatch.filter(e => normalizedQuery.includes(String(e).toLowerCase())).length;
    }
    if (Array.isArray(conditions.filePattern)) {
      total += conditions.filePattern.length;
      // File patterns match against filePath, not query
      const fp = normalizedQuery;
      matched += conditions.filePattern.filter(p => {
        const pat = String(p).toLowerCase().replace(/\*\*/g, '').replace(/\*/g, '');
        return pat && (fp.includes(pat) || normalizedQuery.includes(pat));
      }).length;
    }
    if (total > 0) {
      conditionAdj = matched > 0 ? Math.min(0.12, matched * 0.04) : -0.14;
    }
    // No conditions at all = neutral (0), not penalty
  } else if (Array.isArray(conditions) && conditions.length > 0) {
    const normalizedConditions = conditions
      .map((condition) => String(condition || '').trim().toLowerCase())
      .filter(Boolean);
    const matchedConditions = normalizedConditions.filter((condition) => normalizedQuery.includes(condition));
    if (matchedConditions.length === 0) conditionAdj = -0.14;
    else conditionAdj = Math.min(0.12, matchedConditions.length * 0.04);
  }
  // Phase 108: superseded experience penalty
  const supersededPenalty = data.superseded ? 0.15 : 0;
  // Wave 3: Confidence weighting — low-confidence entries rank lower. In beta
  // mode the weight is the posterior mean (legacy value under low evidence).
  const confWeight = confidenceCtx && confidenceCtx.model === 'beta' && !confidenceCtx.recallMode
    ? betaConfidence(data, confidenceCtx, point ? point.id : null).value
    : computeEffectiveConfidence(data);
  const rawScore = cosine + hitBoost - recencyPenalty - ignorePenalty - irrelevantPenalty - unusedPenalty - noiseReasonPenalty - domainPenalty - projectPenalty + temporalAdj + conditionAdj - supersededPenalty;
  return rawScore * (0.6 + 0.4 * confWeight); // scale: 0.6 floor to avoid zeroing out
}

// opts.rawCosineRank: rank by raw cosine similarity (point.score) instead of the
// penalty-weighted effective score. Used by active recall (semantic-search mode)
// where the penalty stack — which exists to suppress passive-hint noise — must
// not reorder a deliberate query's results. Default path is unchanged.
// opts.rawCosineRank: rank by raw cosine instead of the penalty stack.
// opts.preserveOrder: keep the input order (used by hybrid recall, where RRF
//   fusion has already determined the order); still attaches _effectiveScore
//   from the point's display score so formatPoints labels render sensibly.
// opts.confidenceCtx: the passive path's per-intercept confidence ctx (beta mode).
function rerankByQuality(points, queryDomain, queryProjectSlug, queryText = '', opts = {}) {
  const confidenceCtx = (opts && opts.confidenceCtx) || null;
  const mapped = points.map(p => {
    let data = {};
    try { data = JSON.parse(p.payload?.json || '{}'); } catch { /* default */ }
    const eff = (opts && (opts.rawCosineRank || opts.preserveOrder))
      ? (p.score || 0)
      : computeEffectiveScore(p, data, queryDomain, queryProjectSlug, queryText, confidenceCtx);
    return { ...p, _effectiveScore: eff };
  });
  if (opts && opts.preserveOrder) return mapped; // RRF-fused order is authoritative
  return mapped.sort((a, b) => b._effectiveScore - a._effectiveScore);
}

function getSurfaceCountForProbation(data) {
  if (!data || typeof data !== 'object') return 0;
  if (typeof data.surfaceCount === 'number') {
    // Explicit searches do not spend the limited passive trial. Preserve all
    // historical exposure unless the active subset was recorded explicitly.
    const active = data.activeRecallCount;
    return Number.isSafeInteger(active) && active > 0 && active <= data.surfaceCount
      ? data.surfaceCount - active : data.surfaceCount;
  }
  return (data.signalVersion || 0) >= 2 ? 0 : (data.hitCount || 0);
}

function hasProbationaryT2Debt(data) {
  if (!data || typeof data !== 'object') return true;
  if ((data.ignoreCount || 0) > 0) return true;
  if ((data.irrelevantCount || 0) > 0) return true;
  const noiseCounts = data.noiseReasonCounts || {};
  return Object.values(noiseCounts).some(value => Number(value || 0) > 0);
}

function isProbationaryT2Candidate(point) {
  if (!point || point._collection !== SELFQA_COLLECTION) return false;
  const rawScore = Number(point.score || 0);
  if (rawScore < PROBATIONARY_T2_RAW_SCORE_THRESHOLD) return false;
  let data;
  try { data = JSON.parse(point.payload?.json || '{}'); } catch { return false; }
  if (!data.solution) return false;
  if (computeEffectiveConfidence(data) >= getMinConfidence()) return false;
  if (getSurfaceCountForProbation(data) >= PROBATIONARY_T2_SURFACE_LIMIT) return false;
  if (hasProbationaryT2Debt(data)) return false;
  return true;
}

function selectProbationaryT2Points(points) {
  let selected = false; let probCount = 0;
  return (points || []).map(point => {
    if (selected || !isProbationaryT2Candidate(point)) return point;
    // Allow up to 3 probationary entries per intercept
    if (++probCount >= 3) selected = true;
    return { ...point, _probationaryT2: true };
  });
}

// --- Project Brief scoring (breadth-first, NOT similarity) ---
// Used by src/brief.js to rank a project's learned entries for the SessionStart
// digest. Unlike computeEffectiveScore (which factors cosine similarity to a
// query), the brief has no query — it ranks by how confident + reinforced +
// fresh the engine is about each entry: confidence × hit-count × recency.
const BRIEF_HIT_WEIGHT = 0.25;

function briefRecencyFactor(data) {
  const confirmed = Array.isArray(data?.confirmedAt) ? data.confirmedAt : [];
  const tsRaw = data?.lastHitAt
    || (confirmed.length > 0 ? confirmed[confirmed.length - 1] : null)
    || data?.createdAt
    || null;
  const ts = tsRaw ? new Date(tsRaw).getTime() : NaN;
  if (!Number.isFinite(ts)) return 0.85; // unknown age — mild neutral discount
  const daysAgo = (Date.now() - ts) / 86400000;
  if (daysAgo <= 7) return 1.10;
  if (daysAgo <= 30) return 1.0;
  if (daysAgo <= 90) return 0.85;
  return 0.70;
}

function computeBriefScore(data) {
  const conf = computeEffectiveConfidence(data || {});
  const hitTerm = 1 + Math.log2(1 + (data?.hitCount || 0)) * BRIEF_HIT_WEIGHT;
  return conf * hitTerm * briefRecencyFactor(data);
}

// True when a point's stored experience is a runbook (nodeKind === 'runbook').
// Reads the payload.json blob where buildStorePayload threads the marker.
function isRunbookPoint(point) {
  try {
    return JSON.parse(point?.payload?.json || '{}').nodeKind === 'runbook';
  } catch {
    return false;
  }
}

// §3.2 runbook-float (recallMode only): a runbook is a procedure INDEX for the
// atomic entries it links, so surface it above same-relevance siblings — the
// agent should see the table-of-contents before the individual steps. STABLE:
// preserves the input's relative order within both the runbook group and the
// rest, so the upstream cosine ranking is otherwise untouched. Pure: callers
// (experience-core recall path) pass the already-sorted merged points. Passive
// hints never call this, so their per-leg precision ordering is unchanged.
function floatRunbooks(points) {
  if (!Array.isArray(points) || points.length < 2) return points;
  const runbooks = [];
  const rest = [];
  for (const p of points) (isRunbookPoint(p) ? runbooks : rest).push(p);
  return runbooks.length ? [...runbooks, ...rest] : points;
}

module.exports = {
  computeEffectiveConfidence, computeEffectiveScore, rerankByQuality,
  betaConfidence, confidenceGateDecision, passesConfidenceGate, buildConfidenceCtx,
  LEGACY_HARD_FLOOR,
  getSurfaceCountForProbation, hasProbationaryT2Debt,
  isProbationaryT2Candidate, selectProbationaryT2Points,
  computeBriefScore, briefRecencyFactor,
  isRunbookPoint, floatRunbooks,
};
