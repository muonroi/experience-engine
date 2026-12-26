'use strict';

const { validateBody } = require('../../.experience/src/validate');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const logger = require('../../.experience/src/logger');
const { error, json, readBody, slog } = require('../http');
const { QDRANT_BASE, RUNTIME_JUDGE_WORKER_PATH, TMP_DIR, deriveCallerMeta, loadExperienceCore, qdrantHeaders } = require('../config');
const { KNOWN_COLLECTIONS } = require('./knowledge');
const toolOutcome = require('../../.experience/src/tool-outcome');
const { getExpUser } = require('../../.experience/src/config');
const experimentLog = require('../../.experience/src/experiment');

async function handleIntercept(req, res) {
  const body = await readBody(req);
  const v = validateBody(body, { toolName: { type: 'string', required: true } });
  if (!v.ok) return error(res, v.error);
  const derived = deriveCallerMeta(body);
  const meta = {
    sourceKind: body.sourceKind || 'manual-api',
    sourceRuntime: body.sourceRuntime || 'api',
    sourceSession: body.sourceSession || null,
    cwd: body.cwd || null,
    // Forward caller-side scope hints so applyScopeFilter() in experience-core.js
    // can gate cross-language/framework hints. For clients that pre-flatten
    // (Claude Code hook), top-level body.lang/framework wins; for native
    // clients (muonroi-cli) we derive from toolInput.file_path + cwd.
    lang: derived.lang,
    framework: derived.framework,
    project_slug: derived.project_slug,
  };

  // --- Deterministic static rules (file-size cap, etc.) ---
  // These fire BEFORE embedding lookup, are not subject to ignoreCount
  // throttling, and surface alongside vector-matched suggestions. See
  // .experience/src/static-rules.js for rule definitions.
  let staticHints = [];
  try {
    const { evaluateStaticRules } = require('../../.experience/src/static-rules.js');
    staticHints = evaluateStaticRules(body.toolName, body.toolInput || {}, meta) || [];
  } catch (err) {
    console.error("[handleIntercept] static-rules failed:", err && err.message ? err.message : err);
  }

  // skipRoute=true lets latency-sensitive callers (e.g. CLI hook fast-path)
  // bypass the model-routing side-effect of intercept and only get suggestions.
  // Call labels are for observation only, never for retrieval or authorization.
  const options = {
    skipRoute: !!body.skipRoute,
    ...(typeof body.runtime === 'string' && body.runtime ? { runtime: body.runtime } : {}),
    ...(typeof body.toolUseId === 'string' && body.toolUseId ? { toolUseId: body.toolUseId } : {}),
    ...(typeof body.hookEvent === 'string' && body.hookEvent ? { hookEvent: body.hookEvent } : {}),
  };
  const { interceptWithMeta, intercept: interceptFresh } = loadExperienceCore();
  const resultMeta = typeof interceptWithMeta === 'function'
    ? await interceptWithMeta(body.toolName, body.toolInput || {}, undefined, meta, options)
    : {
      suggestions: await interceptFresh(body.toolName, body.toolInput || {}, undefined, meta),
      surfacedIds: [],
      route: null,
    };
  // Holdout control session (spec §3 A3): no passive engine output at all — that
  // includes the deterministic static-rule hints, which are guidance like any other.
  // The marker tells the hook to skip its own nudges as well.
  if (resultMeta?.experiment?.arm === 'control') {
    return json(res, { suggestions: null, hasSuggestions: false, surfacedIds: [], route: null, experiment: resultMeta.experiment });
  }
  let result = resultMeta?.suggestions ?? null;
  let surfacedIds = resultMeta?.surfacedIds || [];
  if (staticHints.length) {
    const synthIds = staticHints.map((h) => ({ collection: "static-rules", id: h.id, solution: h.line, scope: { lang: "any", framework: "any", project_slug: "any" }, hitCount: 0, ignoreCount: 0, superseded: false, static: true }));
    surfacedIds = synthIds.concat(surfacedIds);
    const lines = staticHints.map((h) => h.line).join("\n");
    result = result ? (lines + "\n" + result) : lines;
  }
  // Server-side stash of surfaced hints so PostToolUse can reconcile them even
  // when the remote client does not echo surfacedIds back (codex-windows path).
  try {
    if (surfacedIds.length && meta.sourceSession) {
      const stashCore = loadExperienceCore();
      if (typeof stashCore._stashSurfacedHints === "function") {
        const bound = body.toolName !== 'UserPrompt' && options.toolUseId;
        stashCore._stashSurfacedHints(surfacedIds, bound ? {
          ...meta, toolUseId: options.toolUseId,
          inputHash: toolOutcome.inputHash(body.toolName, body.toolInput || {}),
        } : meta);
      }
    }
  } catch (stashErr) {
    slog("error", "intercept stash failed", { msg: stashErr?.message, session: meta.sourceSession });
  }
  json(res, {
    suggestions: result,
    hasSuggestions: result !== null,
    surfacedIds: surfacedIds,
    route: resultMeta?.route || null,
    // Present only while an experiment is active (treatment sessions).
    ...(resultMeta?.experiment ? { experiment: resultMeta.experiment } : {}),
  });
}

// Aggregate batch of parallel tool calls into a single reflection-style hint.
// Fires from PostToolBatch Claude Code hook AFTER the batch resolves, BEFORE
// the next model call — so the hint can shape the next assistant turn.
//
// Strategy: concatenate tool commands/files/outputs into one query string,
// route through the standard intercept pipeline to surface scope-filtered
// hints, return the first non-null suggestion as `hint`. Per-tool feedback
// stays handled by /api/posttool — this endpoint is purely additive.
async function handlePostToolBatch(req, res) {
  const body = await readBody(req);
  if (!body || typeof body !== 'object') return error(res, 'request body must be a JSON object');
  if (!Array.isArray(body.tools)) return error(res, 'tools is required and must be an array');
  const tools = body.tools;
  if (tools.length === 0) return json(res, { hint: null });

  const aggregatedCommand = tools
    .map((t) => {
      const ti = t?.tool_input || {};
      if (ti.command) return `${t.tool_name}: ${String(ti.command).slice(0, 200)}`;
      if (ti.file_path) return `${t.tool_name}: ${ti.file_path}`;
      return t.tool_name || '';
    })
    .filter(Boolean)
    .join(' | ');

  const reprToolInput = {
    command: aggregatedCommand,
    file_path: body.representativeFilePath || null,
    batchSize: tools.length,
  };
  const derived = deriveCallerMeta({ ...body, toolInput: reprToolInput });
  const meta = {
    sourceKind: body.sourceKind || 'hook-batch',
    sourceRuntime: body.sourceRuntime || 'claude-code',
    sourceSession: body.sessionId || null,
    cwd: body.cwd || null,
    lang: derived.lang,
    framework: derived.framework,
    project_slug: derived.project_slug,
  };
  const { interceptWithMeta } = loadExperienceCore();
  if (typeof interceptWithMeta !== 'function') return json(res, { hint: null });
  const resultMeta = await interceptWithMeta('PostToolBatch', reprToolInput, undefined, meta, { skipRoute: true, hookEvent: 'PostToolBatch' });
  // A control session's interceptWithMeta already returns no hint; the marker
  // rides along only while an experiment is active.
  json(res, {
    hint: resultMeta?.suggestions ?? null,
    surfacedIds: resultMeta?.surfacedIds || [],
    batchSize: tools.length,
    ...(resultMeta?.experiment ? { experiment: resultMeta.experiment } : {}),
  });
}

function classifyPostToolOutcome(toolName, toolOutput) {
  const tool = (toolName || '').toLowerCase();
  const isMutatingTool = /edit|write|bash|shell|replace|execute_command/i.test(tool);
  if (!isMutatingTool) return null;
  const exitCode = toolOutput?.exit_code ?? toolOutput?.exitCode ?? null;
  if (exitCode !== null && exitCode !== 0) return 'error';
  const hasError = !!(
    toolOutput?.error ||
    toolOutput?.is_error ||
    (typeof toolOutput === 'string' && /^error:/i.test(toolOutput)) ||
    (toolOutput?.output && /error|Error|ERROR|FAIL|fatal|exception/i.test(String(toolOutput.output).slice(0, 500)))
  );
  return hasError ? 'error' : 'success';
}

/**
 * Strict experiment outcome fields for one posttool event (src/tool-outcome.js).
 * `runtime` is the client's experiment label when it sent one; otherwise the
 * legacy sourceRuntime, which is all an older client provides.
 */
function buildPostToolOutcome(body, toolName, toolInput, toolOutput) {
  const hookEvent = typeof body.hookEvent === 'string' && body.hookEvent ? body.hookEvent : 'PostToolUse';
  const runtime = (typeof body.runtime === 'string' && body.runtime) || body.sourceRuntime || null;
  return {
    hookEvent,
    toolUseId: typeof body.toolUseId === 'string' && body.toolUseId ? body.toolUseId : null,
    inputHash: toolOutcome.inputHash(toolName, toolInput),
    ...toolOutcome.strictOutcome({ hookEvent, toolName, toolResponse: body.toolOutput ?? toolOutput, runtime, exitCode: body.exitCode }),
    clientTs: typeof body.clientTs === 'string' ? body.clientTs : null,
    runtime,
  };
}

async function handlePostTool(req, res) {
  const body = await readBody(req);
  const v = validateBody(body, { toolName: { type: 'string', required: true } });
  if (!v.ok) return error(res, v.error);
  const core = loadExperienceCore();
  const reconcilePendingHints = core._reconcilePendingHints;
  const activityLog = core._activityLog;
  const toolName = body.toolName || '';
  const toolInput = body.toolInput || {};
  const toolOutput = body.toolOutput || body.output || body.result || {};
  const surfacedIds = Array.isArray(body.surfacedIds) ? body.surfacedIds : [];
  const meta = {
    sourceKind: body.sourceKind || 'manual-api',
    sourceRuntime: body.sourceRuntime || 'api',
    sourceSession: body.sourceSession || null,
    cwd: body.cwd || null,
    lang: typeof body.lang === 'string' ? body.lang : null,
    framework: typeof body.framework === 'string' ? body.framework : null,
    project_slug: typeof body.project_slug === 'string' ? body.project_slug : null,
  };
  const outcome = buildPostToolOutcome(body, toolName, toolInput, toolOutput);
  // Claude Code's PostToolUseFailure: record the outcome and stop. Before the
  // failure hook was registered this event never reached the server, so running
  // reconcile or the judge on it would change hint evidence under default config.
  const isFailureEvent = toolOutcome.FAILURE_HOOK_EVENTS.has(outcome.hookEvent);

  let reconcile = { touched: [], pending: [], implicitUnused: [], expired: [] };
  if (!isFailureEvent && typeof reconcilePendingHints === 'function') {
    reconcile = await reconcilePendingHints(surfacedIds, toolName, toolInput, {
      ...meta, toolUseId: outcome.toolUseId, inputHash: outcome.inputHash,
    });
  }

  const legacyOutcome = classifyPostToolOutcome(toolName, toolOutput);
  if (typeof activityLog === 'function') {
    activityLog({
      op: 'posttool',
      callScope: toolOutcome.callScope(getExpUser()),
      tool: toolName,
      surfacedCount: surfacedIds.length,
      toolOutcome: legacyOutcome,
      failure: outcome.failure,
      outcomeEvidence: outcome.outcomeEvidence,
      inputHash: outcome.inputHash,
      toolUseId: outcome.toolUseId,
      hookEvent: outcome.hookEvent,
      runtime: outcome.runtime,
      clientTs: outcome.clientTs,
      sourceKind: meta.sourceKind,
      sourceRuntime: meta.sourceRuntime,
      sourceSession: meta.sourceSession,
    });
  }
  // Experiment outcome event (both arms; the analyzer needs the control arm's
  // failures most). Written only while an experiment is active.
  if (experimentLog.isExperimentActive()) {
    experimentLog.noteHoldoutFor(meta.sourceSession, outcome.runtime);
    experimentLog.logOutcome({
      sessionId: meta.sourceSession, toolUseId: outcome.toolUseId, tool: toolName,
      inputHash: outcome.inputHash, failure: outcome.failure, toolOutcome: legacyOutcome,
      clientTs: outcome.clientTs, runtime: outcome.runtime, hookEvent: outcome.hookEvent,
    });
  }
  if (isFailureEvent) {
    return json(res, { ok: true, reconcile, judgeQueued: false, toolOutcome: legacyOutcome });
  }

  if (surfacedIds.length > 0) {
    try {
      fs.mkdirSync(TMP_DIR, { recursive: true });
      const queueFile = path.join(TMP_DIR, `judge-${Date.now()}-${require('node:crypto').randomUUID()}.json`);
      fs.writeFileSync(queueFile, JSON.stringify({
        ts: new Date().toISOString(),
        surfacedIds,
        toolName,
        toolInputObj: toolInput || {},
        toolInput: JSON.stringify(toolInput || {}).slice(0, 300),
        toolOutcome: legacyOutcome,
        sourceSession: meta.sourceSession,
        callerContext: { cwd: meta.cwd, project_slug: meta.project_slug, lang: meta.lang, framework: meta.framework },
      }));
      const worker = childProcess.spawn(process.execPath, [RUNTIME_JUDGE_WORKER_PATH, queueFile], {
        detached: true,
        stdio: 'ignore',
      });
      worker.unref();
    } catch (spawnErr) {
      if (typeof activityLog === 'function') {
        activityLog({
          op: 'posttool-spawn-error',
          tool: toolName,
          message: spawnErr?.message || String(spawnErr),
          sourceRuntime: meta.sourceRuntime,
        });
      }
    }
  }

  json(res, { ok: true, reconcile, judgeQueued: surfacedIds.length > 0, toolOutcome: legacyOutcome });
}

async function handlePromptStale(req, res) {
  const body = await readBody(req);
  const core = loadExperienceCore();
  const reconcileStalePromptSuggestions = core._reconcileStalePromptSuggestions;
  const empty = { ok: true, unused: [], irrelevant: [], expired: [] };
  if (typeof reconcileStalePromptSuggestions !== 'function') {
    return json(res, empty);
  }
  const result = await reconcileStalePromptSuggestions(body.state || {}, body.nextPromptMeta || {});
  json(res, {
    ok: result?.ok !== false,
    unused: result?.unused || [],
    irrelevant: result?.irrelevant || [],
    expired: result?.expired || [],
  });
}

async function handleExtract(req, res) {
  const body = await readBody(req);
  const v = validateBody(body, { transcript: { type: 'string', required: true } });
  if (!v.ok) return error(res, v.error);
  const { extractFromSession, evolve } = loadExperienceCore();
  const projectPath = typeof body.projectPath === 'string' ? body.projectPath : null;
  // Older clients omit meta.source. Recognize a structured conversation only,
  // not arbitrary quoted tool output. Never ingest known temporary test runs.
  if (/(?:^|[/\\])(?:temp|tmp)[/\\]task-run-[\w-]+[/\\]repo(?:[/\\]|$)/i.test(projectPath || '')) {
    slog('info', 'extract_test_skipped');
    return json(res, { accepted: false, async: false, success: true, stored: 0, reason: 'test_workspace' });
  }
  // Standalone tool dumps and checkpoint summaries are not conversations.
  // Never train on quoted commands or corrections embedded in them.
  if (['tool-artifact', 'cli-compact-checkpoint'].includes(body.meta?.source)) {
    const reason = body.meta.source;
    loadExperienceCore()._activityLog?.({ op: 'extract-skip', reason, transcriptLen: body.transcript.length });
    return json(res, { accepted: false, async: false, success: true, stored: 0, reason });
  }
  const tagged = ['cli-exit', 'cli-clear', 'cli-compact'].includes(body.meta?.source);
  const cli = tagged || (!body.meta?.source && !body.sourceRuntime && projectPath &&
    /^\[(?:User|Assistant response|Tool call|System|Previous summary)\]:/.test(body.transcript) &&
    /(?:^|\r?\n\r?\n)\[Tool call\]: [\w.-]+\(/.test(body.transcript) &&
    /\r?\n\r?\n\[Tool result(?: from [^\]\r\n]+)?\]:/.test(body.transcript));
  const derived = deriveCallerMeta(cli ? { ...body, cwd: body.cwd || projectPath } : body);
  if (cli && !derived.project_slug && projectPath) {
    derived.project_slug = require('../../.experience/src/utils').extractCanonicalProjectSlug(projectPath);
  }
  const transcript = cli && /^\[(?:User|Assistant response|Tool call|Tool result|System|Previous summary)/.test(body.transcript)
    ? require('../../.experience/src/context').normalizeCliTranscript(body.transcript)
    : body.transcript;
  const meta = {
    sourceKind: body.sourceKind || (cli ? body.meta?.source || 'cli-compact' : 'manual-api'),
    sourceRuntime: body.sourceRuntime || (cli ? 'muonroi-cli' : 'api'),
    sourceSession: body.sourceSession || (cli && typeof body.meta?.sessionId === 'string' ? body.meta.sessionId : null),
    framework: body.framework || derived.framework || null,
    lang: body.lang || derived.lang || null,
    project_slug: body.project_slug || derived.project_slug || null,
    _preDetectedExperiences: Array.isArray(body.preDetectedExperiences) ? body.preDetectedExperiences : null,
  };
  slog('info', 'extract_api_start', {
    project: body.projectPath || null,
    transcriptLen: (body.transcript || '').length,
    lang: meta.lang,
    framework: meta.framework,
    projectSlug: meta.project_slug,
    sourceRuntime: meta.sourceRuntime,
  });
  // Extraction runs up to MAX_EXTRACTIONS_PER_SESSION per-experience LLM calls
  // (extractQA uses the slow extract model, ~9s each) + embed + Qdrant upsert. That is
  // far too long to keep a client blocked on at cli-exit — the old synchronous await
  // meant a 2s client deadline killed the request and nothing was ever learned.
  // ACK immediately; the long-lived server finishes extraction + consolidation in the
  // background. Clients wait only for this ACK, so no timeout can starve the work.
  json(res, { accepted: true, async: true, success: true });
  extractFromSession(transcript, projectPath, meta)
    .then((stored) => {
      slog('info', 'extract_api_done', {
        project: body.projectPath || null,
        stored,
        sourceRuntime: meta.sourceRuntime,
        async: true,
      });
      // Consolidate only when something new landed. Run it here (after the background
      // extraction) rather than trusting the client to time evolve correctly.
      if (stored > 0) {
        return evolve('post-extract').catch((err) =>
          slog('error', 'extract_evolve_error', { project: body.projectPath || null, error: logger.serializeError(err) }),
        );
      }
    })
    .catch((err) => {
      slog('error', 'extract_api_error', {
        project: body.projectPath || null,
        error: logger.serializeError(err),
        async: true,
      });
    });
}

async function handleEvolve(req, res) {
  const body = await readBody(req).catch(() => ({}));
  const { evolve } = loadExperienceCore();
  const results = await evolve(body.trigger || 'api');
  json(res, { ...results, success: true });
}

// Direct structured-point ingestion — used by backfill scripts (e.g. ingest-bb-to-ee.mts)
// that have curated content + payload to upsert without going through the extraction
// pipeline. Embeds the text via experience-core and upserts to Qdrant directly.
// KNOWN_COLLECTIONS still gates which collections are writable.
async function handleIngestPoint(req, res) {
  const body = await readBody(req);
  const v = validateBody(body, {
    id: { type: 'string', required: true },
    text: { type: 'string', required: true },
    collection: { type: 'string', required: true },
  });
  if (!v.ok) return error(res, v.error);
  if (!KNOWN_COLLECTIONS.has(body.collection)) {
    return error(res, `unknown collection: ${body.collection}`);
  }
  try {
    const { getEmbeddingRaw } = loadExperienceCore();
    const vector = await getEmbeddingRaw(body.text);
    if (!Array.isArray(vector) || vector.length === 0) {
      return error(res, 'embedding_failed');
    }
    const point = {
      id: body.id,
      vector,
      payload: { ...(body.payload || {}), text: body.text },
    };
    const upsert = await fetch(`${QDRANT_BASE}/collections/${body.collection}/points?wait=true`, {
      method: 'PUT',
      headers: qdrantHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ points: [point] }),
    });
    if (!upsert.ok) {
      const errBody = await upsert.text();
      return error(res, `qdrant_upsert_failed: ${upsert.status} ${errBody.slice(0, 200)}`);
    }
    json(res, { id: body.id, collection: body.collection, success: true });
  } catch (err) {
    slog('error', 'ingest_point_error', { error: String(err) });
    return error(res, String(err));
  }
}

module.exports = {
  handleIntercept,
  handlePostToolBatch,
  classifyPostToolOutcome,
  buildPostToolOutcome,
  handlePostTool,
  handlePromptStale,
  handleExtract,
  handleEvolve,
  handleIngestPoint,
};
