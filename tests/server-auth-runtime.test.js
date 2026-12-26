#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..');

function createTempHome(config) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-server-auth-'));
  fs.mkdirSync(path.join(homeDir, '.experience'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.experience', 'store'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.experience', 'tmp'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.experience', 'config.json'),
    JSON.stringify(config, null, 2)
  );
  return homeDir;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((closeErr) => (closeErr ? reject(closeErr) : resolve(port)));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 5000) {
  const started = Date.now();
  while ((Date.now() - started) < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms`);
}

async function startServer(config) {
  const port = await getFreePort();
  const homeDir = createTempHome(config);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      EXP_SERVER_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  let stdout = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(baseUrl);
  } catch (error) {
    child.kill('SIGTERM');
    throw new Error(`${error.message}\n${stderr}`.trim());
  }

  return {
    baseUrl,
    child,
    homeDir,
    get stdout() { return stdout; },
    async stop() {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    },
  };
}

function makeJsonRequest(body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = {};
  return req;
}

function makeJsonResponse() {
  let statusCode = null;
  let payload = '';
  return {
    writeHead(status) {
      statusCode = status;
    },
    end(chunk) {
      payload += chunk || '';
    },
    get statusCode() {
      return statusCode;
    },
    json() {
      return JSON.parse(payload || '{}');
    },
  };
}

test('protected GET endpoints require auth when token is configured', async () => {
  const token = 'test-server-token';
  const runtime = await startServer({
    server: { authToken: token, readAuthToken: 'fixture-read' },
    serverAuthToken: token,
  });

  try {
    const healthRes = await fetch(`${runtime.baseUrl}/health`);
    assert.equal(healthRes.status, 200);

    const fleet = runtime.baseUrl + '/api/clients';
    assert.equal((await fetch(fleet)).status, 401);
    assert.equal((await fetch(fleet, { headers: { Authorization: 'Bearer fixture-read' } })).status, 401);
    const clients = await fetch(fleet, { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(clients.status, 200);
    assert.deepEqual(await clients.json(), { clients: [] });

    const statsUnauthorized = await fetch(`${runtime.baseUrl}/api/stats`);
    assert.equal(statsUnauthorized.status, 401);
    assert.deepEqual(await statsUnauthorized.json(), { error: 'Unauthorized' });

    const statsAuthorized = await fetch(`${runtime.baseUrl}/api/stats`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(statsAuthorized.status, 200);

    const userUnauthorized = await fetch(`${runtime.baseUrl}/api/user`);
    assert.equal(userUnauthorized.status, 401);

    const userAuthorized = await fetch(`${runtime.baseUrl}/api/user`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(userAuthorized.status, 200);
  } finally {
    await runtime.stop();
  }
});

test('near-miss bearer tokens are rejected', async () => {
  const token = 'test-server-token';
  const runtime = await startServer({ server: { authToken: token } });

  try {
    for (const hdr of [`Bearer ${token}x`, `Bearer ${token.slice(0, -1)}`, token, `bearer ${token}`, '']) {
      const res = await fetch(`${runtime.baseUrl}/api/user`, { headers: { Authorization: hdr } });
      assert.equal(res.status, 401, `header ${JSON.stringify(hdr)} must not authenticate`);
    }
  } finally {
    await runtime.stop();
  }
});

test('binds loopback by default without a token, all interfaces with one', async () => {
  const unconfigured = await startServer({});
  try {
    assert.match(unconfigured.stdout, /"host":"127\.0\.0\.1"/);
    assert.doesNotMatch(unconfigured.stdout, /server_unauthenticated/);
  } finally {
    await unconfigured.stop();
  }

  const withToken = await startServer({ server: { authToken: 't' } });
  try {
    assert.match(withToken.stdout, /"host":"\*"/);
  } finally {
    await withToken.stop();
  }
});

test('warns when explicitly exposed without a token', async () => {
  const exposed = await startServer({ server: { host: '0.0.0.0' } });
  try {
    assert.match(exposed.stdout, /server_unauthenticated/);
  } finally {
    await exposed.stop();
  }
});

test('server resolves runtime helpers from the repo .experience directory', () => {
  const serverModule = require(path.join(REPO_ROOT, 'server.js'));
  assert.equal(serverModule.RUNTIME_DIR, path.join(REPO_ROOT, '.experience'));
  assert.equal(serverModule.isProtectedGetPath('/health'), false);
  assert.equal(serverModule.isProtectedGetPath('/api/stats'), true);
  assert.equal(serverModule.isReadOnlyApiPath('/api/stats'), true);
  assert.equal(serverModule.isReadOnlyApiPath('/api/user'), false);
  const core = serverModule.loadExperienceCore();
  assert.equal(typeof core.intercept, 'function');
});

test('POST /api/intercept reuses loaded core and returns hook-mode route null', async () => {
  const serverModule = require(path.join(REPO_ROOT, 'server.js'));
  const corePath = path.join(REPO_ROOT, '.experience', 'experience-core.js');
  const core = serverModule.loadExperienceCore();
  const originalInterceptWithMeta = core.interceptWithMeta;
  let called = 0;
  core.interceptWithMeta = async (toolName, toolInput, _signal, meta) => {
    called += 1;
    assert.equal(toolName, 'UserPrompt');
    assert.equal(toolInput.command, 'fix hook fast path');
    assert.equal(meta.sourceKind, 'codex-hook');
    return {
      suggestions: '💡 [Suggestion] cached core response',
      surfacedIds: [{ collection: 'experience-selfqa', id: 'cached-1' }],
      route: null,
    };
  };

  try {
    const req = makeJsonRequest({
      toolName: 'UserPrompt',
      toolInput: { command: 'fix hook fast path' },
      sourceKind: 'codex-hook',
      sourceRuntime: 'codex-wsl',
      sourceSession: 'server-intercept-test',
      cwd: '/repo/experience-engine',
    });
    const res = makeJsonResponse();
    const started = Date.now();
    await serverModule.handleIntercept(req, res);
    const body = res.json();

    assert.equal(res.statusCode, 200);
    assert.equal(called, 1, 'handleIntercept should use the already loaded module instance');
    assert.ok(Date.now() - started < 1000, 'hook-mode server intercept should not block on a fresh module load');
    assert.equal(body.suggestions, '💡 [Suggestion] cached core response');
    assert.equal(body.hasSuggestions, true);
    assert.deepEqual(body.surfacedIds, [{ collection: 'experience-selfqa', id: 'cached-1' }]);
    assert.equal(body.route, null);
    assert.equal(require.cache[require.resolve(corePath)]?.exports.interceptWithMeta, core.interceptWithMeta);
  } finally {
    core.interceptWithMeta = originalInterceptWithMeta;
  }
});

test('POST /api/prompt-stale calls loaded core helper and returns bounded result', async () => {
  const serverModule = require(path.join(REPO_ROOT, 'server.js'));
  const core = serverModule.loadExperienceCore();
  const originalHelper = core._reconcileStalePromptSuggestions;
  let called = 0;
  core._reconcileStalePromptSuggestions = async (state, nextPromptMeta) => {
    called += 1;
    assert.equal(state.tool, 'UserPrompt');
    assert.equal(nextPromptMeta.prompt, 'next prompt');
    return {
      ok: true,
      unused: [{ collection: 'experience-selfqa', id: 'prompt-stale-1', reason: 'unused' }],
      irrelevant: [],
      expired: [],
      extraIgnored: true,
    };
  };

  try {
    const req = makeJsonRequest({
      state: {
        ts: new Date(Date.now() - 11_000).toISOString(),
        tool: 'UserPrompt',
        sourceHook: 'UserPromptSubmit',
        surfacedIds: [{ collection: 'experience-selfqa', id: 'prompt-stale-1' }],
      },
      nextPromptMeta: {
        prompt: 'next prompt',
        cwd: '/repo/experience-engine',
        sourceKind: 'codex-hook',
      },
    });
    const res = makeJsonResponse();
    await serverModule.handlePromptStale(req, res);
    const body = res.json();

    assert.equal(res.statusCode, 200);
    assert.equal(called, 1);
    assert.deepEqual(body, {
      ok: true,
      unused: [{ collection: 'experience-selfqa', id: 'prompt-stale-1', reason: 'unused' }],
      irrelevant: [],
      expired: [],
    });
  } finally {
    core._reconcileStalePromptSuggestions = originalHelper;
  }
});

test('POST /api/extract forwards source metadata to core extraction', async () => {
  const serverModule = require(path.join(REPO_ROOT, 'server.js'));
  const core = serverModule.loadExperienceCore();
  const originalExtract = core.extractFromSession;
  const originalEvolve = core.evolve;
  let called = 0;
  let captured = null;
  // Extraction is invoked synchronously (before its first await), so `captured` is set
  // by the time handleExtract returns even though the work now runs in the background.
  core.extractFromSession = async (transcript, projectPath, meta) => {
    called += 1;
    captured = { transcript, projectPath, meta };
    return 1;
  };
  // Server now consolidates after a background extraction — stub it so the test does
  // not trigger real evolve side-effects.
  core.evolve = async () => ({});

  try {
    const req = makeJsonRequest({
      transcript: 'ToolOutput: permission denied\nToolCall Bash: chmod 600 /tmp/key',
      projectPath: '/repo/experience-engine',
      sourceKind: 'stop-hook',
      sourceRuntime: 'codex-wsl',
      sourceSession: 'session-extract-1',
    });
    const res = makeJsonResponse();
    await serverModule.handleExtract(req, res);
    const body = res.json();

    assert.equal(res.statusCode, 200);
    assert.equal(called, 1);
    // ACK-immediately envelope — extraction no longer blocks the response.
    assert.deepEqual(body, { accepted: true, async: true, success: true });
    // Source-metadata forwarding is still verified, from the captured invocation.
    assert.equal(captured.transcript, 'ToolOutput: permission denied\nToolCall Bash: chmod 600 /tmp/key');
    assert.equal(captured.projectPath, '/repo/experience-engine');
    assert.deepEqual(captured.meta, {
      sourceKind: 'stop-hook',
      sourceRuntime: 'codex-wsl',
      sourceSession: 'session-extract-1',
      framework: null,
      lang: null,
      project_slug: null,
      _preDetectedExperiences: null,
    });
  } finally {
    core.extractFromSession = originalExtract;
    core.evolve = originalEvolve;
  }
});

test('read auth token only unlocks observability endpoints', async () => {
  const token = 'test-server-token';
  const readToken = 'test-read-token';
  const runtime = await startServer({
    server: { authToken: token, readAuthToken: readToken },
    serverAuthToken: token,
    serverReadAuthToken: readToken,
  });

  try {
    const statsRead = await fetch(`${runtime.baseUrl}/api/stats`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    assert.equal(statsRead.status, 200);

    const userRead = await fetch(`${runtime.baseUrl}/api/user`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    assert.equal(userRead.status, 401);

    const timelineRead = await fetch(`${runtime.baseUrl}/api/timeline?topic=test`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    assert.equal(timelineRead.status, 401);
  } finally {
    await runtime.stop();
  }
});

test('GET /api/timeline searches each experience collection once', async () => {
  const serverModule = require(path.join(REPO_ROOT, 'server.js'));
  const core = serverModule.loadExperienceCore();
  const originalGetEmbeddingRaw = core.getEmbeddingRaw;
  const originalSearchCollection = core.searchCollection;
  const originalGetEdgesOfType = core.getEdgesOfType;
  const searched = [];

  core.getEmbeddingRaw = async () => [0.1, 0.2, 0.3];
  core.searchCollection = async (collection) => {
    searched.push(collection);
    return [];
  };
  core.getEdgesOfType = () => [];

  try {
    const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const res = makeJsonResponse();
    await serverModule.handleTimeline(req, res, new URL('http://localhost/api/timeline?topic=test'));

    assert.equal(res.statusCode, 200);
    assert.deepEqual(searched, [
      'experience-principles',
      'experience-behavioral',
      'experience-selfqa',
    ]);
  } finally {
    core.getEmbeddingRaw = originalGetEmbeddingRaw;
    core.searchCollection = originalSearchCollection;
    core.getEdgesOfType = originalGetEdgesOfType;
  }
});

test('CLI extract preserves session, recognizes compact tool corrections and ignores ordinary chat', async () => {
  const server = require('../server');
  const core = server.loadExperienceCore();
  const { detectExperience } = require('../.experience/src/context');
  const old = core.extractFromSession;
  const rows = [];
  core.extractFromSession = async (transcript, path, meta) => {
    rows.push({ meta, lessons: detectExperience(transcript) });
    return 0;
  };
  const submit = async transcript => {
    const res = makeJsonResponse();
    await server.handleExtract(makeJsonRequest({
      transcript, projectPath: '~/projects/bluebird',
      meta: { sessionId: 'cli-001', source: 'cli-exit' },
    }), res);
    assert.equal(res.json().accepted, true);
  };
  try {
    await submit(['[Tool call]: write_file(path="src/cache.ts", content="old")',
      '[Tool result from write_file]: done', '[Assistant response]: Saved.',
      '[User]: Wrong, use the session key instead.',
      '[Tool call]: write_file(path="src/cache.ts", content="new")'].join('\n\n'));
    await submit('[User]: Can you explain the cache?\n\n[Assistant response]: Yes, settings are local to the workspace.');
    assert.equal(rows[0].meta.sourceSession, 'cli-001');
    assert.equal(rows[0].meta.project_slug, 'bluebird');
    assert.ok(rows[0].lessons.some(e => e.type === 'user_correction'));
    assert.deepEqual(rows[1].lessons, []);
    const legacy = ['[Tool call]: write_file(path="src/cache.ts", content="old")',
      '[Tool result from write_file]: done','[User]: Wrong, use the session key instead.',
      '[Tool call]: write_file(path="src/cache.ts", content="new")'].join('\n\n');
    const untagged=async projectPath=>{
      const res=makeJsonResponse();
      await server.handleExtract(makeJsonRequest({transcript:legacy, projectPath}),res);
      return res.json();
    };
    assert.equal((await untagged('~/projects/bluebird')).accepted,true);
    assert.equal(rows[2].meta.project_slug,'bluebird');
    assert.equal(rows[2].meta.sourceKind,'cli-compact');
    assert.ok(rows[2].lessons.some(e=>e.type==='user_correction'));
    assert.equal((await untagged('~/AppData/Local/Temp/task-run-test/repo')).reason,'test_workspace');
    assert.equal(rows.length,3);
    for (const source of ['tool-artifact','cli-compact-checkpoint','cli-compact']) {
      const res=makeJsonResponse();
      await server.handleExtract(makeJsonRequest({transcript:legacy,projectPath:'~/projects/bluebird',meta:{source}}),res);
      if (source==='cli-compact') {
        assert.equal(rows.at(-1).meta.sourceKind,source);
        assert.ok(rows.at(-1).lessons.some(e=>e.type==='user_correction'));
      } else {
        assert.equal(res.json().reason,source);
        assert.equal(rows.length,3);
      }
    }
    assert.equal(rows.length,4);
  } finally { core.extractFromSession = old; }
});
