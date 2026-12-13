#!/usr/bin/env node
'use strict';
/**
 * interceptor-post.js — PostToolUse hook for Experience Engine feedback loop
 *
 * Strategy: Async LLM judge (judge-worker.js) evaluates whether the agent followed
 * each surfaced hint. PostToolUse writes a queue file and spawns the judge worker
 * detached — zero latency impact on agent flow.
 *
 * Flow:
 *   1. Orphan cleanup — delete stale judge-*.json files older than 60s
 *   2. Read last-suggestions.json (written by PreToolUse interceptor.js)
 *   3. Stale check (10s window)
 *   4. Write judge-{ts}.json queue file (~1ms)
 *   5. Spawn judge-worker.js detached + unref (~1ms)
 *   6. Delete last-suggestions.json
 *   7. Exit (total added latency ~3ms, no inline LLM call)
 *
 * Register in ~/.claude/settings.json:
 *   PostToolUse: [{ matcher: "Edit|Write|Bash", hooks: [{ command: "node ~/.experience/interceptor-post.js" }] }]
 *   PostToolUseFailure: [{ matcher: "Edit|Write|Bash", hooks: [{ command: "node ~/.experience/interceptor-post.js --event=failure" }] }]
 *
 * The failure event only RECORDS the outcome (strict `failure` field, inputHash,
 * tool_use_id, client timestamp): no reconcile, no judge, no state cleanup. Until
 * it was registered the engine never saw a failed Claude Code call at all, so
 * running the verdict pipeline on it now would change hint evidence under
 * default config. See docs/specs/2026-09-25-hint-lift-and-bayesian-confidence.md.
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');

// src/swallow.js records errors this file drops on purpose. An install that
// predates it gets silent no-ops, so a missing module never breaks the hook.
const { swallow, safeUnlink, isMissing } = (() => {
  try { return require('./src/swallow'); }
  catch {
    return {
      swallow() {},
      safeUnlink(file) { try { fs.unlinkSync(file); } catch { /* best-effort */ } },
      isMissing: () => true,
    };
  }
})();

const EXP_DIR    = path.join(os.homedir(), '.experience');
const TMP_DIR    = path.join(EXP_DIR, 'tmp');
const STATE_FILE = path.join(TMP_DIR, 'last-suggestions.json');
const DEBUG_LOG  = process.env.EXPERIENCE_HOOK_DEBUG_LOG
  || path.join(os.homedir(), '.codex', 'log', 'experience-hook-debug.jsonl');

const STALE_MS   = 10_000;
const ORPHAN_TTL = 60_000;

// Explicit runtime tag passed by register-hooks.js (e.g. `--runtime=antigravity`).
const RUNTIME_OVERRIDE = (() => {
  const arg = process.argv.find(a => a.startsWith('--runtime='));
  return arg ? arg.slice('--runtime='.length).trim().toLowerCase() : null;
})();

// Set by register-hooks.js on the PostToolUseFailure registration. hook_event_name
// in the payload says the same thing; the flag covers a payload without it.
const FAILURE_EVENT_FLAG = process.argv.includes('--event=failure');

// Strict outcome classifier shared with the server (src/tool-outcome.js). Absent on
// an un-synced client → the new outcome fields are simply omitted.
let _toolOutcome = null;
function loadToolOutcome() {
  if (_toolOutcome !== null) return _toolOutcome;
  try { _toolOutcome = require(path.join(EXP_DIR, 'src', 'tool-outcome.js')); }
  catch {
    try { _toolOutcome = require(path.join(__dirname, 'src', 'tool-outcome.js')); }
    catch { _toolOutcome = false; }
  }
  return _toolOutcome;
}

let _experiment = null;
function loadExperiment() {
  if (_experiment !== null) return _experiment;
  try { _experiment = require(path.join(EXP_DIR, 'src', 'experiment.js')); }
  catch {
    try { _experiment = require(path.join(__dirname, 'src', 'experiment.js')); }
    catch { _experiment = false; }
  }
  return _experiment;
}

/**
 * Experiment-grade outcome fields for this call, or null when the classifier is
 * unavailable. Logged NEXT TO the legacy toolOutcome, never instead of it — the
 * judge keeps reading toolOutcome unchanged.
 */
function buildOutcomeFields(data, hookEvent, toolName, toolInput, toolOutput) {
  const mod = loadToolOutcome();
  if (!mod) return null;
  try {
    const runtime = mod.detectHookRuntime(RUNTIME_OVERRIDE, process.env, data) || null;
    const exitCode = data.exit_code ?? data.exitCode;
    const signals = { hookEvent, toolName, toolResponse: toolOutput, runtime, exitCode: Number.isSafeInteger(exitCode) ? exitCode : undefined };
    return {
      hookEvent,
      toolUseId: data?.tool_use_id || data?.toolUseId || null,
      inputHash: mod.inputHash(toolName, toolInput),
      ...(mod.strictOutcome ? mod.strictOutcome(signals) : { failure: mod.classifyToolFailure(signals) }),
      clientTs: new Date().toISOString(),
      runtime,
    };
  } catch {
    return null;
  }
}

let _sessionEmit = null;
function loadSessionEmit() {
  if (_sessionEmit !== null) return _sessionEmit;
  try { _sessionEmit = require(path.join(os.homedir(), '.experience', 'src', 'session-emit.js')); }
  catch {
    try { _sessionEmit = require(path.join(__dirname, 'src', 'session-emit.js')); }
    catch { _sessionEmit = false; }
  }
  return _sessionEmit;
}

function debugLog(event) {
  try {
    fs.mkdirSync(path.dirname(DEBUG_LOG), { recursive: true });
    fs.appendFileSync(DEBUG_LOG, JSON.stringify({ ts: new Date().toISOString(), hook: 'interceptor-post', ...event }) + '\n');
  } catch { /* debug log unwritable — nothing left to report to */ }
}

function activityLog(event) {
  if (isRemoteMode()) return;
  try {
    const core = require(path.join(EXP_DIR, 'experience-core.js'));
    if (typeof core._activityLog === 'function') {
      core._activityLog({ op: 'hook', hook: 'interceptor-post', ...event,
        ...(event.stage === 'parsed' && core._callScope ? { callScope: core._callScope() } : {}) });
    }
  } catch { /* no local core on a thin client — the server keeps the activity log */ }
}

function getRemoteClient() {
  try {
    return require(path.join(EXP_DIR, 'remote-client.js'));
  } catch {
    return null;
  }
}

function isRemoteMode() {
  const remote = getRemoteClient();
  if (!remote) return false;
  try {
    return remote.isRemoteEnabled(remote.loadConfig());
  } catch {
    return false;
  }
}

function loadEnricher() {
  try { return require(path.join(os.homedir(), '.experience', 'source-meta-enrich.js')); }
  catch {
    try { return require(path.join(__dirname, 'source-meta-enrich.js')); }
    catch { return null; }
  }
}
const _enricher = loadEnricher();

function buildSourceMeta(data, toolInput) {
  const meta = {
    sourceKind: RUNTIME_OVERRIDE ? `${RUNTIME_OVERRIDE}-hook` : 'codex-hook',
    sourceRuntime: loadToolOutcome()?.sourceRuntime?.(RUNTIME_OVERRIDE, process.env, data) || RUNTIME_OVERRIDE || 'codex',
    sourceSession: data?.session_id || process.env.CODEX_SESSION_ID || null,
  };
  if (_enricher) {
    try {
      const cwd = data?.cwd || process.cwd();
      Object.assign(meta, _enricher.enrichSourceMeta(toolInput, undefined, cwd));
    }
    catch { /* swallow */ }
  }
  return meta;
}

/**
 * Classify tool outcome for hybrid signal in judge queue.
 * Kept here so judge-worker can record toolOutcome without needing outcome logic.
 *
 * @returns {'error'|'success'|null}
 */
function classifyOutcome(toolName, toolInput, toolOutput) {
  const tool = (toolName || '').toLowerCase();
  const isMutatingTool = /edit|write|bash|shell|replace|execute_command/i.test(tool);
  if (!isMutatingTool) return null;

  const hasError = !!(
    toolOutput?.error ||
    toolOutput?.is_error ||
    (typeof toolOutput === 'string' && /^error:/i.test(toolOutput)) ||
    (toolOutput?.output && /error|Error|ERROR|FAIL|fatal|exception/i.test(String(toolOutput.output).slice(0, 500)))
  );

  const exitCode = toolOutput?.exit_code ?? toolOutput?.exitCode ?? null;
  if (exitCode !== null && exitCode !== 0) return 'error';

  if (hasError) return 'error';
  return 'success';
}

const t = setTimeout(() => {
  debugLog({ stage: 'timeout_waiting_for_stdin' });
  process.exit(0);
}, 3000);

// Watchdog: force-quit only if natural drain hangs. Unref'd so it never keeps
// the loop alive on its own — when the handler finishes and undici sockets
// close, the process exits naturally (avoiding the Windows libuv double-close
// assertion that process.exit() trips while sockets are mid-teardown).
const hardExit = setTimeout(() => {
  debugLog({ stage: 'hard_exit' });
  activityLog({ stage: 'hard_exit' });
  process.exit(0);
}, 5000);
hardExit.unref();

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { input += c; });
process.stdin.on('end', async () => {
  clearTimeout(t);
  debugLog({ stage: 'stdin_end', bytes: input.length });
  activityLog({ stage: 'stdin_end', bytes: input.length });

  try {
    // --- Step 1: Orphan cleanup — delete judge-*.json files older than 60s ---
    try {
      fs.mkdirSync(TMP_DIR, { recursive: true });
      const cutoff = Date.now() - ORPHAN_TTL;
      for (const f of fs.readdirSync(TMP_DIR)) {
        if (f.startsWith('judge-') && f.endsWith('.json')) {
          const fp = path.join(TMP_DIR, f);
          try {
            const stat = fs.statSync(fp);
            if (stat.mtimeMs < cutoff) fs.unlinkSync(fp);
          } catch { /* skip individual file errors */ }
        }
      }
    } catch { /* tmp dir may not exist yet */ }

    // --- Step 2: Read last-suggestions.json if present ---
    let state = null;
    try {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      state = JSON.parse(raw);
    } catch (err) { if (!isMissing(err)) swallow('interceptor-post.readState', err); }

    // Parse PostToolUse input
    let data;
    try { data = JSON.parse(input || '{}'); } catch { data = {}; }

    const toolName   = data.tool_name  || data.toolName  || data.toolCall?.name || '';
    const toolInput  = data.tool_input || data.input     || data.toolCall?.args || {};
    const hookEvent  = data.hook_event_name || data.hookEvent || (FAILURE_EVENT_FLAG ? 'PostToolUseFailure' : 'PostToolUse');
    const isFailureEvent = hookEvent === 'PostToolUseFailure';
    // A failure event carries no tool_response; its error lives at the top level.
    // Shape it so the legacy classifier (toolOutcome) reads 'error' for it too.
    const toolOutput = isFailureEvent
      ? {
        error: data.error || data.failure_reason || data.error_details || 'tool call failed',
        is_error: true,
        ...(data.is_interrupt === true ? { interrupted: true } : {}),
      }
      : (data.tool_response ?? data.toolResponse ?? data.output ?? data.result ?? {});
    const sourceMeta = buildSourceMeta(data, toolInput);
    const outcome = buildOutcomeFields(data, hookEvent, toolName, toolInput, toolOutput);
    const rawId = data.tool_use_id || data.toolUseId;
    const toolUseId = typeof rawId === 'string' && rawId.trim() ? rawId : null;
    // Antigravity transcript reconstruction: record the tool result so the
    // extractor can pair it with the PreToolUse tool_use (trap/recipe signals).
    if (RUNTIME_OVERRIDE === 'antigravity') {
      const emit = loadSessionEmit();
      if (emit) {
        const body = typeof toolOutput === 'string'
          ? toolOutput
          : (toolOutput?.output ?? toolOutput?.stdout ?? toolOutput?.content ?? toolOutput);
        emit.appendRuntimeEvent({
          runtime: 'antigravity',
          sessionId: data.session_id || data.tool_use_id || data.turn_id || null,
          cwd: data.cwd || process.cwd(),
          role: 'tool',
          blocks: [emit.toolResultBlock(body)],
        });
      }
    }
    let surfacedIds = [];
    if (state?.ts) {
      const ageMs = Date.now() - new Date(state.ts).getTime();
      if (ageMs > STALE_MS) {
        debugLog({ stage: 'stale_state', ageMs });
        activityLog({ stage: 'stale_state', ageMs, tool: state.tool || null });
        safeUnlink(STATE_FILE, 'interceptor-post.unlinkState');
        state = null;
      }
    }
    if (state?.surfacedIds?.length > 0) surfacedIds = state.surfacedIds;

    debugLog({ stage: 'parsed', tool: toolName, surfacedCount: surfacedIds.length });
    activityLog({
      stage: 'parsed',
      tool: toolName,
      surfacedCount: surfacedIds.length,
      surfaced: surfacedIds.slice(0, 8).map(s => ({ collection: s.collection, pointId: String(s.id || '').slice(0, 8) })),
      toolOutcome: classifyOutcome(toolName, toolInput, toolOutput),
      hookEvent, toolUseId,
      ...(outcome ? { failure: outcome.failure, outcomeEvidence: outcome.outcomeEvidence, inputHash: outcome.inputHash, runtime: outcome.runtime || sourceMeta.sourceRuntime } : {}),
      ...sourceMeta
    });

    const remote = getRemoteClient();
    if (remote) {
      const config = remote.loadConfig();
      if (remote.isRemoteEnabled(config)) {
        try { await remote.flushQueueForHook({ config }); } catch (err) { swallow('interceptor-post.flushQueue', err); }
        // A PostToolUse event with no tool name is meaningless to the server —
        // /api/posttool rejects it with 400 "toolName is required". Posting it
        // anyway lands a permanent-poison record in the offline queue (some
        // codex/antigravity hook payloads carry no tool_name). Skip the remote
        // round-trip entirely; still drain the queue and clean up local state.
        if (!String(toolName || '').trim()) {
          debugLog({ stage: 'remote_posttool_skipped_no_tool', surfacedCount: surfacedIds.length });
          try { remote.maybeSpawnExtractDrain({ config }); } catch (err) { swallow('interceptor-post.spawnExtractDrain', err); }
          if (state && !isFailureEvent) safeUnlink(STATE_FILE, 'interceptor-post.unlinkState');
          process.exitCode = 0; return;
        }
        const body = {
          toolName,
          toolInput,
          toolOutput,
          // The failure event records the outcome only; the pending surfaced ids
          // belong to the PostToolUse that will never come for this call.
          surfacedIds: isFailureEvent ? [] : surfacedIds,
          cwd: data.cwd || process.cwd(),
          ...sourceMeta,
          hookEvent, toolUseId,
          ...(Number.isSafeInteger(data.exit_code ?? data.exitCode) ? { exitCode: data.exit_code ?? data.exitCode } : {}),
          ...(outcome ? { clientTs: outcome.clientTs, runtime: outcome.runtime } : {}),
        };
        try {
          await remote.postJsonForHook('/api/posttool', body, { config });
          debugLog({ stage: 'remote_posttool_sent', tool: toolName, surfacedCount: surfacedIds.length });
        } catch (sendErr) {
          remote.queueRequest('POST', '/api/posttool', body);
          debugLog({ stage: 'remote_posttool_queued', tool: toolName, surfacedCount: surfacedIds.length, message: sendErr?.message || String(sendErr) });
        }
        try { remote.maybeSpawnExtractDrain({ config }); } catch (err) { swallow('interceptor-post.spawnExtractDrain', err); }
        if (state && !isFailureEvent) safeUnlink(STATE_FILE, 'interceptor-post.unlinkState');
        process.exitCode = 0; return;
      }
    }

    // Local mode: the experiment outcome event (remote mode: the server writes it).
    // Only while an experiment is active; both arms.
    if (outcome) {
      const experiment = loadExperiment();
      try {
        if (experiment && experiment.isExperimentActive()) {
          experiment.noteHoldoutFor(sourceMeta.sourceSession, outcome.runtime);
          experiment.logOutcome({
            sessionId: sourceMeta.sourceSession, toolUseId: outcome.toolUseId, tool: toolName,
            inputHash: outcome.inputHash, failure: outcome.failure,
            toolOutcome: classifyOutcome(toolName, toolInput, toolOutput),
            clientTs: outcome.clientTs, runtime: outcome.runtime, hookEvent: outcome.hookEvent,
          });
        }
      } catch { /* the experiment must never break the hook */ }
    }

    // Failure event, local mode: the outcome records above are all it does.
    // Leave reconcile, the judge and last-suggestions.json exactly as they were
    // before this event was wired.
    if (isFailureEvent) {
      debugLog({ stage: 'failure_event_recorded', tool: toolName });
      process.exitCode = 0; return;
    }

    // Reconcile repeated no-touch behavior across pending hints, regardless of whether
    // this PostToolUse has a fresh last-suggestions state.
    try {
      const core = require(path.join(EXP_DIR, 'experience-core.js'));
      if (typeof core._reconcilePendingHints === 'function') {
        const pendingResult = await core._reconcilePendingHints(surfacedIds, toolName, toolInput, sourceMeta);
        debugLog({
          stage: 'pending_reconciled',
          tool: toolName,
          touched: pendingResult.touched.length,
          pending: pendingResult.pending.length,
          implicitUnused: pendingResult.implicitUnused.length,
        });
        activityLog({
          stage: 'pending_reconciled',
          tool: toolName,
          touched: pendingResult.touched.length,
          pending: pendingResult.pending.length,
          implicitUnused: pendingResult.implicitUnused.length,
          ...sourceMeta,
        });
      }
    } catch (pendingErr) {
      debugLog({ stage: 'pending_error', message: pendingErr?.message || String(pendingErr) });
    }

    if (surfacedIds.length === 0) {
      debugLog({ stage: 'no_surfaced_ids' });
      activityLog({ stage: 'no_surfaced_ids', tool: toolName || null, ...sourceMeta });
      if (state) safeUnlink(STATE_FILE, 'interceptor-post.unlinkState');
      process.exitCode = 0; return;
    }

    // --- Step 4: Write judge queue file ---
    const queueFile = path.join(TMP_DIR, `judge-${Date.now()}.json`);
    try {
      fs.mkdirSync(TMP_DIR, { recursive: true });
      fs.writeFileSync(queueFile, JSON.stringify({
        ts:          new Date().toISOString(),
        surfacedIds,
        toolName,
        toolInputObj: toolInput || {},
        toolInput:   JSON.stringify(toolInput || {}).slice(0, 300),
        toolOutcome: classifyOutcome(toolName, toolInput, toolOutput),
        sourceSession: sourceMeta.sourceSession || null,
      }));

      // --- Step 5: Spawn judge-worker detached + unref ---
      const workerPath = path.join(EXP_DIR, 'judge-worker.js');
      const worker = require('child_process').spawn(
        process.execPath,
        [workerPath, queueFile],
        { detached: true, stdio: 'ignore' }
      );
      worker.unref(); // parent exits immediately, worker continues in background

      debugLog({ stage: 'judge_spawned', queueFile, surfacedCount: surfacedIds.length });
      activityLog({
        stage: 'judge_spawned',
        tool: toolName,
        queueFile: path.basename(queueFile),
        surfacedCount: surfacedIds.length,
        surfaced: surfacedIds.slice(0, 8).map(s => ({ collection: s.collection, pointId: String(s.id || '').slice(0, 8) })),
        toolOutcome: classifyOutcome(toolName, toolInput, toolOutput),
        ...sourceMeta
      });
    } catch (spawnErr) {
      // Spawn failure must never block PostToolUse
      debugLog({ stage: 'spawn_error', message: spawnErr?.message });
      activityLog({ stage: 'spawn_error', tool: toolName, message: spawnErr?.message || String(spawnErr), ...sourceMeta });
    }

    // --- Step 6: Delete last-suggestions.json ---
    safeUnlink(STATE_FILE, 'interceptor-post.unlinkState');
    debugLog({ stage: 'done', processed: surfacedIds.length });
    activityLog({
      stage: 'done',
      tool: toolName,
      processed: surfacedIds.length,
      surfaced: surfacedIds.slice(0, 8).map(s => ({ collection: s.collection, pointId: String(s.id || '').slice(0, 8) })),
      toolOutcome: classifyOutcome(toolName, toolInput, toolOutput),
      ...sourceMeta
    });

  } catch (error) {
    debugLog({ stage: 'error', message: error?.message || String(error) });
    activityLog({ stage: 'error', message: error?.message || String(error) });
  }

  // Exit naturally so undici sockets close cleanly; hardExit (unref'd) is the
  // watchdog if drain ever hangs. See hardExit comment above.
  process.exitCode = 0;
});
