'use strict';

const { formatPoints } = require('./format');
const { pointSourceKey } = require('./utils');

// Fixed, deliberately untrained projections. The normalized Qdrant cosine
// supplies the embedding component of Q.K. The small signed token projections
// below let the trigger (K) and remedy (V) supply different information.
const D = 64;
function project(text) {
  const out = new Float64Array(D);
  const tokens = String(text || '').slice(0, 1024).toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) || [];
  for (const token of new Set(tokens)) {
    let hash = 2166136261;
    for (let i = 0; i < token.length; i++) hash = Math.imul(hash ^ token.charCodeAt(i), 16777619);
    out[hash & (D - 1)] += hash < 0 ? -1 : 1;
  }
  const norm = Math.hypot(...out) || 1;
  return out.map(x => x / norm);
}
function dot(a, b) {
  let result = 0;
  for (let i = 0; i < a.length; i++) result += a[i] * b[i];
  return result;
}
function best(scores, mask) {
  let index = -1;
  for (let i = 0; i < scores.length; i++) {
    if (mask[i] && (index < 0 || scores[i] > scores[index])) index = i;
  }
  return index;
}

// Input order is the existing T1, then T2 ordering. All indices are local
// to this one request and depth. Never emit text, IDs, weights or vectors.
function compare(query, items) {
  if (items.length === 0) return { n: 0, base: -1, qk: -1, qkv: -1, preFloor: -1 };
  const q = project(query);
  const values = [];
  const logits = items.map(item => {
    if (!Number.isFinite(item.cosine) || !Number.isFinite(item.effective)) throw new Error('Invalid score');
    const k = project(item.trigger);
    const v = project(item.solution);
    // Give confirmed remedies more influence without inferring quality
    // from tool outcomes, surface counts or the current action.
    const strength = 0.5 + 0.5 * Math.min(1, Math.max(0, Number(item.validated) || 0) / 3);
    values.push(v.map(x => x * strength));
    return Math.sqrt(D) * (0.75 * item.cosine + 0.25 * dot(q, k));
  });
  const max = Math.max(...logits);
  const weights = logits.map(x => Math.exp(x - max));
  const total = weights.reduce((a, b) => a + b, 0);
  const z = new Float64Array(D);
  for (let i = 0; i < items.length; i++) {
    for (let j = 0; j < D; j++) z[j] += weights[i] / total * values[i][j];
  }
  const qk = items.map((p, i) => p.effective + 0.05 * logits[i]);
  const qkv = qk.map((score, i) => score + 0.18 * dot(z, values[i]));
  const mask = items.map(p => p.above);
  return { n: items.length, base: mask.indexOf(true), qk: best(qk, mask),
    qkv: best(qkv, mask), preFloor: best(qkv, items.map(() => true)) };
}

function evaluate({ k, tiers, rank, rejected, confidenceCtx, query, primary, diagnostics }) {
  const retrieved = tiers[0].length + tiers[1].length;
  function run(allowMissing) {
    const losses = { duplicate: 0 };
    const { r1, r2 } = rank(diagnostics ? { losses, allowMissing } : null);
    const points = [...r1, ...r2];
    const eligible = new Map();
    const above = new Set();
    const formatCounts = { scoreRejected: 0, confidenceRejected: 0 };
    const rejections = {};
    formatPoints(points, {
      confidenceCtx, preTool: formatCounts,
      onReject(reason) { rejections[reason] = (rejections[reason] || 0) + 1; },
      onCandidate(point, exp) {
        eligible.set(pointSourceKey(point), { cosine: point.score, effective: point._effectiveScore,
          trigger: exp.trigger, solution: exp.solution, validated: exp.validatedCount });
      },
      onLine(line, point) { above.add(pointSourceKey(point)); },
    });
    const missingSolution = points.length - formatCounts.confidenceRejected - eligible.size -
      Object.values(rejections).reduce((a, b) => a + b, 0);
    const reasons = { ...losses, ...rejections, confidence: formatCounts.confidenceRejected,
      missingSolution, belowFloor: eligible.size - above.size };
    const lost = Object.fromEntries(Object.entries(reasons).filter(([, n]) => n > 0));
    if (diagnostics && Object.values(lost).reduce((a, b) => a + b, above.size) !== retrieved) {
      throw new Error('Unbalanced gate accounting');
    }
    return { eligible, above, lost };
  }
  const main = run(false);
  const added = ids => [...ids].filter(id => !primary.has(id)).length;
  const original = { k, retrieved, eligible: main.eligible.size, added: added(main.eligible.keys()),
    aboveFloor: main.above.size, addedAboveFloor: added(main.above) };
  if (!diagnostics) return original;
  const items = [...main.eligible.entries()].map(([id, item]) => ({ ...item, above: main.above.has(id) }));
  const qkv = compare(query, items);
  // Only the widest prefix needs a second pass. Never route the relaxed
  // candidates to attention, feedback, surface tracking or display.
  const extra = {};
  if (k === 32) {
    const alt = main.lost.missingLanguage ? run(true) : main;
    const diff = (a, b) => [...a].filter(id => !b.has(id)).length;
    extra.allowMissing = { gained: diff(alt.eligible.keys(), main.eligible),
      lost: diff(main.eligible.keys(), alt.eligible), gainedAbove: diff(alt.above, main.above),
      lostAbove: diff(main.above, alt.above), reasons: alt.lost };
  }
  return { ...original, rejectedProject: rejected, losses: main.lost, qkv, ...extra };
}
module.exports = { compare, evaluate };
