#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// src/swallow.js records errors this file drops on purpose. An install that
// predates it gets silent no-ops, so a missing module never breaks the hook.
const { swallow, safeUnlink } = (() => {
  try { return require('./src/swallow'); }
  catch {
    return {
      swallow() {},
      safeUnlink(file) { try { fs.unlinkSync(file); } catch { /* best-effort */ } },
    };
  }
})();

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_HOOK_TIMEOUT_MS = 1200;
const DEFAULT_HOOK_FLUSH_TIMEOUT_MS = 150;
const DEFAULT_HOOK_FLUSH_LIMIT = 1;
const DEFAULT_EXTRACT_TIMEOUT_MS = 60000;
const DEFAULT_FLUSH_LIMIT = 10;
let queueSeq = 0;

function getHomeDir() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function getExperienceDir(homeDir = getHomeDir()) {
  return path.join(homeDir, '.experience');
}

function getConfigPath(homeDir = getHomeDir()) {
  return path.join(getExperienceDir(homeDir), 'config.json');
}

function getQueueDir(homeDir = getHomeDir()) {
  return path.join(getExperienceDir(homeDir), 'offline-queue');
}

function getQuarantineDir(homeDir = getHomeDir()) {
  return path.join(getExperienceDir(homeDir), 'offline-queue-quarantine');
}

// A permanent (non-retriable) HTTP status: the request is malformed or rejected
// on its own merits and will NEVER succeed on retry, so it must be moved aside
// instead of blocking the queue head. 429 (rate limit) and 408 (timeout) are
// transient and explicitly excluded — those get the break-and-backoff path.
function isPermanentHttpError(status) {
  return typeof status === 'number' && status >= 400 && status < 500
    && status !== 429 && status !== 408;
}

function getTmpDir(homeDir = getHomeDir()) {
  return path.join(getExperienceDir(homeDir), 'tmp');
}

function safeReadJson(filePath, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function loadConfig(homeDir = getHomeDir()) {
  return safeReadJson(getConfigPath(homeDir), {});
}

function getServerBaseUrl(config = loadConfig()) {
  const raw = String(config.serverBaseUrl || '').trim();
  if (!raw) return '';
  return raw.replace(/\/+$/, '');
}

function isRemoteEnabled(config = loadConfig()) {
  return !!getServerBaseUrl(config);
}

function getServerAuthToken(config = loadConfig()) {
  return String(config.serverAuthToken || '').trim();
}

function getRemoteTimeoutMs(config = loadConfig()) {
  const timeoutMs = Number(config.serverTimeoutMs || 0);
  return timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
}

function getHookTimeoutMs(config = loadConfig()) {
  const timeoutMs = Number(config.serverHookTimeoutMs || 0);
  if (timeoutMs > 0) return timeoutMs;
  return Math.min(getRemoteTimeoutMs(config), DEFAULT_HOOK_TIMEOUT_MS);
}

function getExtractTimeoutMs(config = loadConfig()) {
  const timeoutMs = Number(config.serverExtractTimeoutMs || 0);
  if (timeoutMs > 0) return timeoutMs;
  return Math.max(getRemoteTimeoutMs(config), DEFAULT_EXTRACT_TIMEOUT_MS);
}

function buildHeaders(config = loadConfig(), extraHeaders = {}) {
  /** @type {Record<string, string>} */
  const headers = { ...extraHeaders };
  const token = getServerAuthToken(config);
  if (token) headers.Authorization = `Bearer ${token}`;
  // Install-time commit fingerprint. Server logs a stale_client warning when
  // this differs from its own — gives admins visibility into clients that
  // never ran `bash upgrade.sh`. Absent is also a signal (very old client).
  const commit = typeof config.installCommit === 'string' ? config.installCommit.trim().slice(0, 12) : '';
  if (commit) headers['X-EE-Client-Commit'] = commit;
  return headers;
}

async function requestJson(method, requestPath, body, options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const config = options.config || loadConfig(homeDir);
  const baseUrl = options.baseUrl || getServerBaseUrl(config);
  if (!baseUrl) {
    throw new Error('remote serverBaseUrl is not configured');
  }

  const headers = buildHeaders(config, options.headers || {});
  if (config.version === 'thin-client' && !options.baseUrl) {
    try {
      const manager = require('./client-manager');
      Object.assign(headers, manager.headers(getExperienceDir(homeDir), requestPath));
      if (headers['X-EE-Client-Id'] && requestPath === '/api/intercept') {
        headers['X-EE-Client-Event'] = body?.hookEvent === 'UserPromptSubmit' ? 'prompt' : 'pre';
      }
    } catch { /* An old or incomplete install still serves hooks. */ }
  }
  // Force the connection closed after each hook request. undici (global fetch)
  // pools keep-alive sockets; a socket still tearing down when a hook calls
  // process.exit() trips a libuv assertion on Windows
  // (`!(handle->flags & UV_HANDLE_CLOSING)`, src/win/async.c:76), crashing the
  // child. Closing per-request keeps process teardown clean and deterministic.
  if (headers.Connection === undefined && headers.connection === undefined) {
    headers.Connection = 'close';
  }
  let payload;
  if (body !== undefined && body !== null) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(options.timeoutMs || getRemoteTimeoutMs(config)),
  });

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  if (!res.ok) {
    const error = /** @type {Error & {status?: number, body?: any}} */ (new Error(json?.error || text || `${method} ${requestPath} failed`));
    error.status = res.status;
    error.body = json;
    throw error;
  }

  return json;
}

function queueRequest(method, requestPath, body, options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const queueDir = getQueueDir(homeDir);
  fs.mkdirSync(queueDir, { recursive: true });
  const record = {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    method,
    path: requestPath,
    body,
    attempts: 0,
  };
  queueSeq = (queueSeq + 1) % 1_000_000;
  const seq = String(queueSeq).padStart(6, '0');
  const filePath = path.join(queueDir, `${Date.now()}-${seq}-${record.id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(record, null, 2));
  return { filePath, record };
}

function readQueue(homeDir = getHomeDir()) {
  const queueDir = getQueueDir(homeDir);
  if (!fs.existsSync(queueDir)) return [];
  const files = fs.readdirSync(queueDir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  return files.map((name) => path.join(queueDir, name));
}

async function flushQueue(options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const allowedPaths = Array.isArray(options.allowedPaths) && options.allowedPaths.length > 0
    ? new Set(options.allowedPaths)
    : null;
  const files = readQueue(homeDir);
  const results = { sent: 0, remaining: readQueue(homeDir).length, failed: [], quarantined: 0 };
  let processed = 0;

  for (const filePath of files) {
    if (processed >= (options.limit || DEFAULT_FLUSH_LIMIT)) break;
    const record = safeReadJson(filePath, null);
    if (!record || !record.method || !record.path) {
      safeUnlink(filePath, 'remote-client.dropInvalidRecord');
      continue;
    }
    if (allowedPaths && !allowedPaths.has(record.path)) {
      continue;
    }
    try {
      await requestJson(record.method, record.path, record.body, options);
      safeUnlink(filePath, 'remote-client.dequeue');
      results.sent++;
      processed++;
    } catch (error) {
      record.attempts = (record.attempts || 0) + 1;
      record.lastError = error.message || String(error);
      record.lastTriedAt = new Date().toISOString();
      // Permanent 4xx (e.g. 400 "toolName is required"): the record is poison
      // and will never drain. Quarantine it and KEEP GOING so it can't block the
      // valid events queued behind it (head-of-line blocking). Transient errors
      // (network/timeout/429/5xx) fall through to break-and-backoff below.
      if (isPermanentHttpError(error.status)) {
        try {
          const qDir = getQuarantineDir(homeDir);
          fs.mkdirSync(qDir, { recursive: true });
          fs.renameSync(filePath, path.join(qDir, path.basename(filePath)));
        } catch {
          safeUnlink(filePath, 'remote-client.dropPoisonRecord');
        }
        results.quarantined++;
        continue;
      }
      try { fs.writeFileSync(filePath, JSON.stringify(record, null, 2)); } catch (err) { swallow('remote-client.persistAttempts', err); }
      results.failed.push({ file: path.basename(filePath), error: record.lastError });
      break;
    }
  }

  results.remaining = readQueue(homeDir).length;
  return results;
}

async function postJson(requestPath, body, options = {}) {
  return requestJson('POST', requestPath, body, options);
}

async function flushQueueForHook(options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const config = options.config || loadConfig(homeDir);
  return flushQueue({
    ...options,
    homeDir,
    config,
    limit: options.limit || DEFAULT_HOOK_FLUSH_LIMIT,
    timeoutMs: options.timeoutMs || getHookTimeoutMs(config) || DEFAULT_HOOK_FLUSH_TIMEOUT_MS,
    allowedPaths: options.allowedPaths || ['/api/posttool', '/api/feedback', '/api/route-feedback'],
  });
}

async function postJsonForHook(requestPath, body, options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const config = options.config || loadConfig(homeDir);
  return postJson(requestPath, body, {
    ...options,
    homeDir,
    config,
    timeoutMs: options.timeoutMs || getHookTimeoutMs(config),
  });
}

function maybeSpawnExtractDrain(options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const queueDir = getQueueDir(homeDir);
  if (!fs.existsSync(queueDir)) return false;

  // Spawn the background drainer whenever ANYTHING is queued — not just extract
  // events. High-latency clients (e.g. Windows over Cloudflare, where a POST with
  // Connection: close takes ~3s) cannot deliver posttool/feedback events within
  // the ~1.2s inline hook budget, so they queue on every tool call. Without a
  // general drain the queue grows one file per call and never clears. The drainer
  // (exp-client-drain.js, no --extract-only → all paths) runs detached with a 60s
  // timeout, so it is zero-latency to the agent and has ample time for slow
  // round-trips. The 60s lock below still caps it to one run per minute.
  const hasQueued = fs.readdirSync(queueDir).some((name) => name.endsWith('.json'));
  if (!hasQueued) return false;

  const tmpDir = getTmpDir(homeDir);
  const lockPath = path.join(tmpDir, 'client-drain.lock');
  try {
    const stat = fs.statSync(lockPath);
    if ((Date.now() - stat.mtimeMs) < 60_000) return false;
  } catch { /* no lock file — free to take */ }

  const scriptPath = path.join(getExperienceDir(homeDir), 'exp-client-drain.js');
  const compactPath = path.join(getExperienceDir(homeDir), 'extract-compact.js');
  if (!fs.existsSync(scriptPath) || !fs.existsSync(compactPath)) return false;

  fs.mkdirSync(tmpDir, { recursive: true });
  const child = spawn(process.execPath, [scriptPath], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
    },
  });
  child.unref();
  return true;
}

// --- Experiment arm memory (session holdout) -------------------------------------
// The server marks every intercept / brief response of an active experiment with
// `experiment: {arm, salt, share}`; a control session must then get no passive
// engine output, including the nudges the HOOKS add on their own (risk gate,
// prompt auto-recall). A hook that times out waiting for the server has no marker,
// so each marker seen is remembered per session here and consulted on the next
// hook of that session. The marker's salt and share are kept too: the arm is a
// pure hash of (salt, session), so a NEW session whose first hook times out gets
// its arm computed here instead of leaking a nudge. Best-effort: one small JSON
// file, pruned after a day.
const ARM_MEMORY_TTL_MS = 24 * 60 * 60 * 1000;
// Short on purpose: nothing tells a client an experiment ended, so stale params
// would hold new sessions in a control arm that no longer exists.
const HOLDOUT_PARAMS_TTL_MS = 2 * 60 * 60 * 1000;
const HOLDOUT_PARAMS_KEY = '__holdout__';

function armMemoryPath(homeDir = getHomeDir()) {
  return path.join(getTmpDir(homeDir), 'experiment-arms.json');
}

// Same rule as experiment.normalizeSessionId: '', 'null' and 'undefined' are a
// missing id after a String() upstream, never a session.
function normalizeArmSessionId(sessionId) {
  if (sessionId === null || sessionId === undefined) return null;
  const s = String(sessionId).trim();
  return !s || s === 'null' || s === 'undefined' ? null : s;
}

function holdoutParamsOf(marker) {
  if (!marker || typeof marker.salt !== 'string') return null;
  const share = Number(marker.share);
  return Number.isFinite(share) && share >= 0 && share <= 1 ? { salt: marker.salt, share } : null;
}

function rememberExperimentArm(sessionId, marker, homeDir = getHomeDir()) {
  const sid = normalizeArmSessionId(sessionId);
  const arm = marker && typeof marker.arm === 'string' ? marker.arm : null;
  if (!sid || !arm) return false;
  const file = armMemoryPath(homeDir);
  const state = safeReadJson(file, {}) || {};
  const cutoff = Date.now() - ARM_MEMORY_TTL_MS;
  for (const key of Object.keys(state)) {
    if (!state[key] || typeof state[key].ts !== 'number' || state[key].ts < cutoff) delete state[key];
  }
  const params = holdoutParamsOf(marker);
  const prevParams = state[HOLDOUT_PARAMS_KEY];
  const paramsFresh = prevParams && Date.now() - prevParams.ts < HOLDOUT_PARAMS_TTL_MS / 2
    && prevParams.salt === params?.salt && prevParams.share === params?.share;
  const armKnown = state[sid] && state[sid].arm === arm;
  if (armKnown && (!params || paramsFresh)) return true;
  state[sid] = { arm, ts: Date.now() };
  if (params) state[HOLDOUT_PARAMS_KEY] = { ...params, ts: Date.now() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
  return true;
}

let _bayes = null;
function loadBayes() {
  if (_bayes === null) {
    try { _bayes = require('./src/bayes'); } catch { _bayes = false; /* install predates it: no computed arm */ }
  }
  return _bayes || null;
}

function recallExperimentArm(sessionId, homeDir = getHomeDir()) {
  const sid = normalizeArmSessionId(sessionId);
  if (!sid) return null;
  const state = safeReadJson(armMemoryPath(homeDir), {}) || {};
  const entry = state[sid];
  if (entry && typeof entry.ts === 'number' && Date.now() - entry.ts <= ARM_MEMORY_TTL_MS && typeof entry.arm === 'string') {
    return entry.arm;
  }
  // No marker seen for this session yet: compute its arm from the last params.
  const params = state[HOLDOUT_PARAMS_KEY];
  if (!params || typeof params.ts !== 'number' || Date.now() - params.ts > HOLDOUT_PARAMS_TTL_MS) return null;
  const bayes = loadBayes();
  if (!bayes || !(params.share > 0)) return null;
  return bayes.unitHash(`${params.salt}|holdout|${sid}`) < params.share ? 'control' : 'treatment';
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_HOOK_FLUSH_TIMEOUT_MS,
  DEFAULT_HOOK_FLUSH_LIMIT,
  DEFAULT_EXTRACT_TIMEOUT_MS,
  DEFAULT_FLUSH_LIMIT,
  loadConfig,
  getServerBaseUrl,
  getServerAuthToken,
  getRemoteTimeoutMs,
  getHookTimeoutMs,
  getExtractTimeoutMs,
  isRemoteEnabled,
  requestJson,
  postJson,
  postJsonForHook,
  queueRequest,
  readQueue,
  flushQueue,
  flushQueueForHook,
  maybeSpawnExtractDrain,
  getQueueDir,
  getQuarantineDir,
  isPermanentHttpError,
  rememberExperimentArm,
  recallExperimentArm,
};
