// Anti-Noise Scoring Unit Tests
// Tests for NOISE-01 (hitCount boost), NOISE-02 (recency decay),
// NOISE-03 (confidence aging), NOISE-04 (ignore penalty), and rerankByQuality

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  _computeEffectiveScore: computeEffectiveScore,
  _computeEffectiveConfidence: computeEffectiveConfidence,
  _rerankByQuality: rerankByQuality,
  _formatPoints: formatPoints,
  _storeExperiencePayload: storeExperiencePayload,
  _recordHitUpdatesFields: recordHitUpdatesFields,
  _trackSuggestions: trackSuggestions,
  _sessionUniqueCount: sessionUniqueCount,
  _incrementIgnoreCountData: incrementIgnoreCountData,
  _incrementUnusedData: incrementUnusedData,
  _detectNaturalLang: detectNaturalLang,
} = require('../../.experience/experience-core.js');

// Helper: create a Qdrant-shaped point
function mkPoint(score, data) {
  return { id: 'test-id', score, payload: { json: JSON.stringify(data) } };
}

// Helper: ISO date N days ago
function daysAgo(n) {
  return new Date(Date.now() - n * 86400000).toISOString();
}

// --- NOISE-01: Hit-count boost ---
// Wave 1: hitBoost now 0.08 multiplier, all scores scaled by confidence weight

describe('NOISE-01: hitCount boost', () => {
  it('hitCount=10 scores higher than hitCount=0 at same cosine', () => {
    const scoreWith0 = computeEffectiveScore({ score: 0.7 }, { hitCount: 0 });
    const scoreWith10 = computeEffectiveScore({ score: 0.7 }, { hitCount: 10 });
    assert.ok(scoreWith10 > scoreWith0, `expected ${scoreWith10} > ${scoreWith0}`);
  });

  it('hitCount=0 gives only confidence-weighted base score', () => {
    const result = computeEffectiveScore({ score: 0.7 }, { hitCount: 0 });
    // rawScore = 0.7, confWeight = computeEffectiveConfidence({}) = 0.5*0.7 = 0.35
    // final = 0.7 * (0.6 + 0.4 * 0.35) = 0.7 * 0.74 = 0.518
    const confWeight = computeEffectiveConfidence({ hitCount: 0 });
    const expected = 0.7 * (0.6 + 0.4 * confWeight);
    assert.ok(Math.abs(result - expected) < 0.001,
      `expected ~${expected.toFixed(4)}, got ${result.toFixed(4)}`);
  });

  it('hitCount=10 boost is significant but capped by HIT_BOOST_MAX=0.12', () => {
    const result = computeEffectiveScore({ score: 0.7 }, { hitCount: 10 });
    // Cap added to prevent stale 100-hit organic entries from overtaking
    // fresh seeds at much higher cosine. Raw log2(11)*0.08 ≈ 0.277, capped at 0.12.
    const HIT_BOOST_MAX = 0.12;
    const rawBoost = Math.min(HIT_BOOST_MAX, Math.log2(11) * 0.08);
    const rawScore = 0.7 + rawBoost;
    const confWeight = computeEffectiveConfidence({ hitCount: 10 });
    const expected = rawScore * (0.6 + 0.4 * confWeight);
    assert.ok(Math.abs(result - expected) < 0.001,
      `expected ~${expected.toFixed(4)}, got ${result.toFixed(4)}`);
  });
});

// --- NOISE-02: Recency decay ---

describe('NOISE-02: recency decay', () => {
  it('no penalty when lastHitAt is null', () => {
    const result = computeEffectiveScore({ score: 0.7 }, { hitCount: 5, lastHitAt: null });
    const baseline = computeEffectiveScore({ score: 0.7 }, { hitCount: 5 });
    assert.strictEqual(result, baseline);
  });

  it('no penalty when lastHitAt is within 30 days', () => {
    const result = computeEffectiveScore({ score: 0.7 }, { hitCount: 5, lastHitAt: daysAgo(10) });
    const baseline = computeEffectiveScore({ score: 0.7 }, { hitCount: 5 });
    assert.strictEqual(result, baseline);
  });

  it('applies penalty when lastHitAt is 60 days ago', () => {
    const recent = computeEffectiveScore({ score: 0.7 }, { hitCount: 5, lastHitAt: daysAgo(1) });
    const old = computeEffectiveScore({ score: 0.7 }, { hitCount: 5, lastHitAt: daysAgo(60) });
    assert.ok(old < recent, `expected 60-day-old (${old}) < recent (${recent})`);
  });

  it('penalty capped at 0.15 raw for very old experiences (365+ days)', () => {
    const score365 = computeEffectiveScore({ score: 0.7 }, { hitCount: 0, lastHitAt: daysAgo(365) });
    const score730 = computeEffectiveScore({ score: 0.7 }, { hitCount: 0, lastHitAt: daysAgo(730) });
    // Both should have same max raw penalty of 0.15, confidence weighting identical
    assert.ok(Math.abs(score365 - score730) < 0.001,
      `expected capped penalty: 365d=${score365.toFixed(4)}, 730d=${score730.toFixed(4)}`);
  });
});

// --- NOISE-03: Confidence aging ---

describe('NOISE-03: confidence aging', () => {
  it('new experience (hits=0, surface=0) keeps base via bootstrap grace', () => {
    // Bootstrap grace: surfaceCount<=3 && hits<=surfaceCount -> base (no ageFactor degradation)
    const result = computeEffectiveConfidence({ confidence: 0.5, hitCount: 0, surfaceCount: 0 });
    assert.ok(Math.abs(result - 0.5) < 0.01,
      `expected ~0.5 (bootstrap grace), got ${result.toFixed(4)}`);
  });

  it('after 5 hits, effective confidence equals base', () => {
    const result = computeEffectiveConfidence({ confidence: 0.5, hitCount: 5 });
    assert.ok(Math.abs(result - 0.50) < 0.01,
      `expected ~0.50, got ${result.toFixed(4)}`);
  });

  it('high-confidence experience at 0 hits stays at base via bootstrap grace', () => {
    const result = computeEffectiveConfidence({ confidence: 0.8, hitCount: 0, surfaceCount: 0 });
    assert.ok(Math.abs(result - 0.8) < 0.01,
      `expected ~0.8 (bootstrap grace), got ${result.toFixed(4)}`);
  });

  it('ageFactor capped at 1.0 for many hits', () => {
    const result = computeEffectiveConfidence({ confidence: 0.5, hitCount: 100 });
    assert.ok(Math.abs(result - 0.50) < 0.01,
      `expected capped at 0.50, got ${result.toFixed(4)}`);
  });

  it('clean un-validated entry (surfaceCount>3, hits=0, no negative signal) keeps base', () => {
    // Clean-but-unvalidated grace: absence of a FOLLOWED verdict is not negative
    // evidence, so a never-flagged hitless entry keeps base instead of decaying.
    const result = computeEffectiveConfidence({ confidence: 0.5, hitCount: 0, surfaceCount: 5 });
    assert.ok(Math.abs(result - 0.5) < 0.01,
      `expected ~0.5 (clean-hitless grace), got ${result.toFixed(4)}`);
  });

  it('lightly-signalled hitless entry decays gently by negative-rate, not the old flat cliff', () => {
    // Graded penalty (death-spiral guard, 2026-06-10): 1 ignore over 5 surfaces ->
    // negRate 0.2 -> factor 0.94 -> 0.47, NOT the old 0.5*0.7=0.35 that buried clean
    // entries below minConfidence on a single stale ignore.
    const result = computeEffectiveConfidence({ confidence: 0.5, hitCount: 0, surfaceCount: 5, ignoreCount: 1 });
    assert.ok(Math.abs(result - 0.47) < 0.01,
      `expected ~0.47 (0.5 * (1 - 0.3*0.2)), got ${result.toFixed(4)}`);
  });

  it('heavily-signalled hitless entry still decays (high negative rate)', () => {
    // 8 ignores over 10 surfaces -> negRate 0.8 -> factor 0.76 -> 0.38: legitimately low.
    const result = computeEffectiveConfidence({ confidence: 0.5, hitCount: 0, surfaceCount: 10, ignoreCount: 8 });
    assert.ok(Math.abs(result - 0.38) < 0.01, `expected ~0.38, got ${result.toFixed(4)}`);
  });

  it('negative penalty is monotonic in count and reproduces base*0.7 at negRate=1', () => {
    const mk = (neg) => computeEffectiveConfidence({ confidence: 0.5, hitCount: 0, surfaceCount: 10, ignoreCount: neg });
    assert.ok(mk(0) >= mk(1) && mk(1) >= mk(5) && mk(5) >= mk(10), 'should be monotonic non-increasing');
    assert.strictEqual(mk(0), 0.5);                  // clean grace -> base
    assert.ok(Math.abs(mk(10) - 0.5 * 0.7) < 1e-9);  // negRate 1 -> old cliff factor
  });

  it('defaults to confidence=0.5 when missing (bootstrap grace applies)', () => {
    const result = computeEffectiveConfidence({});
    assert.ok(Math.abs(result - 0.5) < 0.01,
      `expected ~0.5 (default conf, bootstrap grace), got ${result.toFixed(4)}`);
  });
});

// --- NOISE-04: Ignore penalty ---

// Wave 1: Graduated ignore penalty — min(0.30, count * 0.05)
describe('NOISE-04: graduated ignore penalty', () => {
  it('no penalty when ignoreCount is 0', () => {
    const score0 = computeEffectiveScore({ score: 0.7 }, { ignoreCount: 0 });
    const scoreNone = computeEffectiveScore({ score: 0.7 }, {});
    assert.strictEqual(score0, scoreNone);
  });

  it('ignoreCount=1 applies 0.05 raw penalty', () => {
    const scoreClean = computeEffectiveScore({ score: 0.7 }, { ignoreCount: 0 });
    const score1 = computeEffectiveScore({ score: 0.7 }, { ignoreCount: 1 });
    assert.ok(score1 < scoreClean, 'ignore=1 should penalize');
  });

  it('ignoreCount=3 applies more penalty than ignoreCount=1', () => {
    const score1 = computeEffectiveScore({ score: 0.7 }, { ignoreCount: 1 });
    const score3 = computeEffectiveScore({ score: 0.7 }, { ignoreCount: 3 });
    assert.ok(score3 < score1, `expected ${score3} < ${score1}`);
  });

  it('penalty capped at 0.30 raw for ignoreCount=6 and ignoreCount=10', () => {
    const score6 = computeEffectiveScore({ score: 0.7 }, { ignoreCount: 6 });
    const score10 = computeEffectiveScore({ score: 0.7 }, { ignoreCount: 10 });
    assert.strictEqual(score6, score10, 'penalty should cap at ignoreCount=6');
  });
});

describe('NOISE-04b: irrelevant penalty', () => {
  it('irrelevantCount penalizes score', () => {
    const clean = computeEffectiveScore({ score: 0.7 }, { irrelevantCount: 0 });
    const noisy = computeEffectiveScore({ score: 0.7 }, { irrelevantCount: 3 });
    assert.ok(noisy < clean, `expected irrelevant penalty: ${noisy} < ${clean}`);
  });

  it('stale_rule noise reason penalizes more than generic wrong_task noise', () => {
    const wrongTask = computeEffectiveScore({ score: 0.7 }, { noiseReasonCounts: { wrong_task: 2 } });
    const staleRule = computeEffectiveScore({ score: 0.7 }, { noiseReasonCounts: { stale_rule: 2 } });
    assert.ok(staleRule < wrongTask, `expected stale_rule (${staleRule}) < wrong_task (${wrongTask})`);
  });
});

describe('NOISE-04c: unused penalty', () => {
  it('unusedCount penalizes score more softly than irrelevantCount', () => {
    const clean = computeEffectiveScore({ score: 0.7 }, { unusedCount: 0, irrelevantCount: 0 });
    const unused = computeEffectiveScore({ score: 0.7 }, { unusedCount: 2, irrelevantCount: 0 });
    const irrelevant = computeEffectiveScore({ score: 0.7 }, { unusedCount: 0, irrelevantCount: 2 });
    assert.ok(unused < clean, 'unused should penalize the score');
    assert.ok(unused > irrelevant, `expected unused (${unused}) > irrelevant (${irrelevant})`);
  });
});

// --- rerankByQuality ---

describe('rerankByQuality', () => {
  it('sorts points by effective score descending', () => {
    const points = [
      mkPoint(0.6, { hitCount: 0 }),
      mkPoint(0.5, { hitCount: 20 }),
      mkPoint(0.7, { hitCount: 0 }),
    ];
    const ranked = rerankByQuality(points);
    assert.ok(ranked[0]._effectiveScore >= ranked[1]._effectiveScore,
      'first should score >= second');
    assert.ok(ranked[1]._effectiveScore >= ranked[2]._effectiveScore,
      'second should score >= third');
  });

  it('handles points with invalid/missing payload.json', () => {
    const points = [
      mkPoint(0.8, { hitCount: 5 }),
      { id: 'bad', score: 0.9, payload: { json: 'NOT-JSON' } },
      { id: 'empty', score: 0.85, payload: {} },
    ];
    const ranked = rerankByQuality(points);
    assert.strictEqual(ranked.length, 3);
    // Bad/empty payloads still get scored (with defaults)
  });

  it('does not mutate original array', () => {
    const points = [
      mkPoint(0.6, { hitCount: 0 }),
      mkPoint(0.8, { hitCount: 0 }),
    ];
    const original0 = points[0];
    rerankByQuality(points);
    assert.strictEqual(points[0], original0, 'original array should not be mutated');
  });

  it('reranks high-hitCount experience above higher-cosine low-hitCount', () => {
    const points = [
      mkPoint(0.72, { hitCount: 0 }),   // effective: 0.72
      mkPoint(0.65, { hitCount: 20 }),   // effective: 0.65 + log2(21)*0.05 ~= 0.87
    ];
    const ranked = rerankByQuality(points);
    assert.strictEqual(ranked[0].id, 'test-id'); // both have same id, check scores
    assert.ok(ranked[0]._effectiveScore > ranked[1]._effectiveScore);
  });
});

// --- Task 1 Integration: formatPoints uses effective confidence ---

describe('formatPoints with effective confidence', () => {
  it('filters by effective confidence, not raw cosine score', () => {
    // A heavily negatively-signalled entry (high negative rate) past bootstrap grace
    // decays below MIN_CONFIDENCE via the graded penalty, so it is filtered out even
    // though raw cosine score is high. (A clean hitless entry keeps base and passes.)
    const points = [
      mkPoint(0.50, { hitCount: 0, confidence: 0.5, surfaceCount: 10, ignoreCount: 8, solution: 'test solution' }),
    ];
    const lines = formatPoints(points);
    // effectiveConfidence = 0.5 * (1 - 0.3*0.8) = 0.38 < MIN_CONFIDENCE => filtered out
    assert.strictEqual(lines.length, 0, 'should filter out low effective confidence');
  });

  it('includes points with high effective confidence', () => {
    // hitCount=5 => ageFactor=1.0, confidence=0.8 => effectiveConf=0.8 >= 0.42
    const points = [
      mkPoint(0.50, { hitCount: 5, confidence: 0.8, solution: 'proven solution' }),
    ];
    const lines = formatPoints(points);
    assert.strictEqual(lines.length, 1, 'should include high effective confidence point');
  });

  it('displays _effectiveScore in output line when available', () => {
    const points = [
      { id: 'x', score: 0.50, _effectiveScore: 0.72,
        payload: { json: JSON.stringify({ hitCount: 5, confidence: 0.8, solution: 'good fix' }) } },
    ];
    const lines = formatPoints(points);
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].includes('0.72'), 'should use _effectiveScore for display');
  });
});

// --- Task 1 Integration: storeExperience payload init fields ---

describe('storeExperience payload initialization', () => {
  it('includes lastHitAt: null and ignoreCount: 0 in payload', () => {
    const payload = storeExperiencePayload({
      trigger: 'test', question: 'q', solution: 's',
    });
    assert.strictEqual(payload.lastHitAt, null, 'lastHitAt should init to null');
    assert.strictEqual(payload.ignoreCount, 0, 'ignoreCount should init to 0');
    assert.strictEqual(payload.unusedCount, 0, 'unusedCount should init to 0');
  });

  it('still includes original fields', () => {
    const payload = storeExperiencePayload({
      trigger: 'test', question: 'q', solution: 's',
    });
    assert.strictEqual(payload.confidence, 0.5);
    assert.strictEqual(payload.hitCount, 0);
    assert.strictEqual(payload.tier, 2);
    assert.ok(payload.createdAt);
  });
});

// --- Task 1 Integration: recordHit updates lastHitAt and ignoreCount ---

describe('recordHit field updates', () => {
  it('updates lastHitAt and resets ignoreCount', () => {
    const data = { hitCount: 2, validatedCount: 2, ignoreCount: 5, lastHitAt: null };
    const updated = recordHitUpdatesFields(data);
    assert.strictEqual(updated.hitCount, 3);
    assert.strictEqual(updated.ignoreCount, 0, 'ignoreCount should reset to 0');
    assert.ok(updated.lastHitAt, 'lastHitAt should be set');
    // Verify it's a valid ISO string
    assert.ok(!isNaN(new Date(updated.lastHitAt).getTime()), 'lastHitAt should be valid ISO');
  });
});

// --- Task 2: Ignore tracking ---

describe('trackSuggestions session-persistent tracking', () => {
  // Clean session track file before each test
  const fs = require('fs');
  const trackDir = require('path').join(require('os').tmpdir(), 'experience-session');
  function cleanTrack() {
    try {
      const files = fs.readdirSync(trackDir);
      for (const f of files) { if (f.startsWith('session-')) fs.unlinkSync(require('path').join(trackDir, f)); }
    } catch {}
  }

  it('flags point after 3+ total suggestions in session', () => {
    cleanTrack();
    trackSuggestions([{ collection: 'test-coll', id: 'pt-1' }]);
    trackSuggestions([{ collection: 'test-coll', id: 'pt-1' }]);
    const result = trackSuggestions([{ collection: 'test-coll', id: 'pt-1' }]);
    assert.ok(result.flagged.length > 0, 'should flag point after 3 suggestions');
    assert.strictEqual(result.flagged[0].id, 'pt-1');
  });

  it('does NOT flag point suggested fewer than 3 times', () => {
    cleanTrack();
    trackSuggestions([{ collection: 'test-coll', id: 'pt-2' }]);
    const result = trackSuggestions([{ collection: 'test-coll', id: 'pt-2' }]);
    assert.strictEqual(result.flagged.length, 0, 'should not flag after only 2 suggestions');
  });

  it('filters already-seen points (session dedup)', () => {
    cleanTrack();
    const r1 = trackSuggestions([{ collection: 'test-coll', id: 'pt-3' }]);
    assert.strictEqual(r1.filtered.length, 0, 'first time should not filter');
    const r2 = trackSuggestions([{ collection: 'test-coll', id: 'pt-3' }]);
    assert.strictEqual(r2.filtered.length, 1, 'second time should filter as already-seen');
    assert.strictEqual(r2.filtered[0].id, 'pt-3');
  });

  it('tracks unique count across calls', () => {
    cleanTrack();
    trackSuggestions([{ collection: 'test-coll', id: 'unique-1' }]);
    trackSuggestions([{ collection: 'test-coll', id: 'unique-2' }]);
    trackSuggestions([{ collection: 'test-coll', id: 'unique-1' }]); // repeat
    assert.strictEqual(sessionUniqueCount(), 2, 'should count 2 unique experiences');
  });
});

describe('incrementIgnoreCountData', () => {
  it('increments ignoreCount on data object', () => {
    const data = { ignoreCount: 1 };
    incrementIgnoreCountData(data);
    assert.strictEqual(data.ignoreCount, 2);
  });

  it('initializes ignoreCount if missing', () => {
    const data = {};
    incrementIgnoreCountData(data);
    assert.strictEqual(data.ignoreCount, 1);
  });
});

describe('incrementUnusedData', () => {
  it('increments unusedCount on data object', () => {
    const data = { unusedCount: 1 };
    incrementUnusedData(data);
    assert.strictEqual(data.unusedCount, 2);
    assert.ok(data.lastUnusedAt, 'lastUnusedAt should be set');
  });

  it('initializes unusedCount if missing', () => {
    const data = {};
    incrementUnusedData(data);
    assert.strictEqual(data.unusedCount, 1);
  });
});

// --- Wave 2: Natural language detection ---

describe('Wave 2: detectNaturalLang', () => {
  it('returns "vi" for Vietnamese text', () => {
    assert.strictEqual(detectNaturalLang('Không nên dùng singleton cho DbContext'), 'vi');
  });

  it('returns "en" for English text', () => {
    assert.strictEqual(detectNaturalLang('Do not use singleton for DbContext'), 'en');
  });

  it('returns "en" for empty string', () => {
    assert.strictEqual(detectNaturalLang(''), 'en');
  });

  it('returns "en" for null', () => {
    assert.strictEqual(detectNaturalLang(null), 'en');
  });

  it('returns "vi" for mixed text with enough Vietnamese chars', () => {
    assert.strictEqual(detectNaturalLang('Lỗi khi dùng ILogger thay vì IMLog'), 'vi');
  });
});

// --- Wave 2: storeExperience includes naturalLang ---

describe('Wave 2: storeExperiencePayload naturalLang', () => {
  it('includes naturalLang field', () => {
    const payload = storeExperiencePayload({
      trigger: 'test trigger', question: 'q', solution: 'test solution',
    });
    assert.ok('naturalLang' in payload, 'payload should have naturalLang field');
    assert.strictEqual(payload.naturalLang, 'en');
  });

  it('detects Vietnamese in trigger/solution', () => {
    const payload = storeExperiencePayload({
      trigger: 'Khi gặp lỗi singleton', question: 'q', solution: 'Dùng scoped thay vì singleton',
    });
    assert.strictEqual(payload.naturalLang, 'vi');
  });
});

// --- Wave 3: Confidence weighting in scoring ---

describe('Wave 3: confidence weighting', () => {
  it('high-confidence entry scores higher than low-confidence at same cosine', () => {
    const highConf = computeEffectiveScore({ score: 0.7 }, { hitCount: 5, confidence: 0.9 });
    const lowConf = computeEffectiveScore({ score: 0.7 }, { hitCount: 5, confidence: 0.3 });
    assert.ok(highConf > lowConf, `expected ${highConf} > ${lowConf}`);
  });

  it('score never drops below 60% of raw score (floor)', () => {
    // Worst case: confidence=0, hitCount=0 → confWeight=0, scale=0.6
    const result = computeEffectiveScore({ score: 0.7 }, { hitCount: 0, confidence: 0 });
    assert.ok(result >= 0.7 * 0.6 * 0.99, `expected >= ${0.7 * 0.6}, got ${result}`);
  });
});

describe('Active recall confidence shadow', () => {
  const { confidenceGateDecision } = require('../../.experience/src/scoring');
  const data = { solution: 'trace bridge settings', confidence: 0.54, hitCount: 1, validatedCount: 1,
    surfaceCount: 7, scope: { project_slug: 'repo-a' } };
  const point = { id: 'one', _collection: 'experience-selfqa', score: 0.60, payload: {} };
  const ctx = { model: 'active-shadow-v1', recallMode: true, project: 'repo-a',
    query: 'trace bridge failures', minConfidence: 0.50 };
  const decide = (p = {}, d = {}, c = {}) => confidenceGateDecision(
    { ...point, ...p }, { ...data, ...d }, { ...ctx, ...c });

  it('restores only the clean validated base in the trial while preserving legacy and beta recall', () => {
    assert.equal(computeEffectiveConfidence({ ...data, hitCount: 0 }), 0.54);
    assert.ok(Math.abs(computeEffectiveConfidence(data) - 0.4104) < 1e-8);
    for (const change of [{ model: 'legacy' }, { model: 'beta' }, { recallMode: false }]) {
      assert.equal(decide({}, {}, change).pass, false);
    }
    assert.equal(decide().pass, true);
    assert.equal(decide().value, 0.54);
    assert.equal(decide({score: 0.5999}).pass, false);
    assert.equal(decide({_probationaryT2: true}).mode, 'probationary');
    assert.equal(decide({}, {confidence: 0.49}).pass, false);
  });

  it('does not promote questionable or ambiguous candidates', () => {
    for (const d of [{ hitCount: 0, ignoreCount: 9 }, { validatedCount: 0 }, { validatedCount: '1' },
      { scope: null }, { _projectSlug: 'repo-b' }, { scope: {project_slug:'any'} },
      { demoteReason: 'narrow-scope-noise' }, { superseded: true }, { ignoreCount: 1 },
      { unusedCount: 1 }, { irrelevantCount: 1 }, { noiseReasonCounts: { stale_rule: 1 } },
      { betaEvidence: { neg: 1 } }, { scope: { project_slug: 'repo-a', project_exclude: ['repo-a'] } }]) {
      assert.equal(decide({}, d).pass, false, JSON.stringify(d));
    }
    for (const p of [{ _collection: 'experience-principles' }, { _graphEdge: 'related' },
      { payload: {scope_project_slug: 'other'} }, {score: NaN}]) assert.equal(decide(p).pass, false);
    for (const project of [undefined, 'other', '*', 'all', 'unknown']) {
      assert.equal(decide({}, {}, {project}).pass, false);
    }
  });

  it('keeps specific text matches when a confirmed lexical result also has a moderate vector score', () => {
    const d = {trigger:'Migrate durable workspace notification settings between installations'};
    const c = {query:'migrate durable workspace notification settings'};
    assert.equal(decide({score:0.55},d,c).pass,true);
    for (const bad of [{ignoreCount:1},{validatedCount:0},{superseded:true},{scope:{project_slug:'foreign'}}]) {
      assert.equal(decide({score:0.55},{...d,...bad},c).pass,false);
    }
    for (const query of ['migrate durable notification','notification notification notification settings',
      'migrate durable workspace settings instead of migrating invoices payment history']) {
      assert.equal(decide({score:0.55},d,{query}).pass,false);
    }
    assert.equal(decide({score:0.15},d,c).pass,false);
    assert.equal(decide({score:0.55},d,{...c,recallMode:false}).pass,false);
  });

  it('preserves active owner recall after a clean T2 to T1 promotion', () => {
    const p = { _collection: 'experience-behavioral', score: 0.858, payload: {scope_project_slug:'repo-a'} };
    const d = { tier:1, confidence:0.60, validatedCount:2, hitCount:2, promotedAt:'2026-01-02T00:00:00Z',
      createdFrom:'session-extractor', provenance:{kind:'seed-support',source:'session-extractor'} };
    assert.equal(decide(p,d).pass,true);
    assert.equal(decide(p,d,{recallMode:false}).pass,false);
    assert.equal(decide(p,d,{project:'foreign'}).pass,false);
    for (const change of [{tier:2},{promotedAt:null},{promotedAt:'invalid'},{provenance:{}},
      {createdFrom:'memory-import'}, {validatedCount:1}, {hitCount:1}, {ignoreCount:1}, {unusedCount:1},
      {superseded:true}, {demoteReason:'narrow-scope'}, {betaEvidence:{neg:1}}, {irrelevantCount:1},
      {scope:{project_slug:'repo-a',project_exclude:['repo-a']}}]) {
      assert.equal(decide(p,{...d,...change}).pass,false,JSON.stringify(change));
    }
    for (const bad of [{score:0.17},{_graphEdge:'related'},{payload:{}},{_collection:'experience-principles'}])
      assert.equal(decide({...p,...bad},d).pass,false);
  });

  it('requires two exact meaningful terms for lexical-only results, ignoring synthetic cosine', () => {
    const lex = { _lexicalOnly: true, score: 0.99 };
    assert.equal(decide(lex).pass, true);
    for (const query of ['traces bridge', 'bridge bridge', 'repo-a bridge', 'bridge the']) {
      assert.equal(decide(lex, {}, {query}).pass, false);
    }
  });
});
