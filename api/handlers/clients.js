'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { AUTH_TOKEN } = require('../config');
const { json, error, slog } = require('../http');
const store = path.join(require('node:os').homedir(), '.experience', 'managed-clients.json');
const ttl = 90 * 86400000;
const maxClients = 500;
const routes = new Map([['/api/posttool', 'post'], ['/api/project-brief', 'brief'],
  ['/api/recall', 'recall'], ['/api/extract', 'extract']]);

// A successful request proves delivery to this brain. It cannot prove that an
// agent acted on a suggestion, nor that a quiet hook is disabled.
function metadata(headers, route) {
  const id = headers['x-ee-client-id'], name = headers['x-ee-client-name'];
  const version = headers['x-ee-client-version'], mode = headers['x-ee-client-auto'];
  const result = headers['x-ee-client-result'];
  const event = route === '/api/intercept' ? headers['x-ee-client-event'] : routes.get(route);
  if (!/^[a-f0-9]{24}$/.test(id || '') || !/^[a-zA-Z0-9_.-]{1,32}$/.test(name || '') ||
      !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version || '') || !['on', 'off'].includes(mode) ||
      !['installed', 'checked', 'updated', 'rolled-back', 'manual', 'failed'].includes(result) ||
      !event || (route === '/api/intercept' && !['pre', 'prompt'].includes(event))) return null;
  return { id, name, version, auto: mode === 'on', result, event };
}

function inventory(file = store) {
  const rows = new Map();
  let dirty = false;
  function prune(now) {
    for (const [key, value] of rows) if (now - value.lastSeen > ttl) { rows.delete(key); dirty = true; }
    while (rows.size > maxClients) { rows.delete(rows.keys().next().value); dirty = true; }
  }
  try {
    for (const row of JSON.parse(fs.readFileSync(file, 'utf8'))) rows.set(row.id, row);
    prune(Date.now());
  } catch (err) { if (err.code !== 'ENOENT') slog('warn', 'client_inventory_read_failed'); }
  function flush() {
    if (!dirty) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + '.tmp', JSON.stringify([...rows.values()]), { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
      dirty = false;
    } catch { slog('warn', 'client_inventory_save_failed'); }
  }
  function record({ event, ...client }, now = Date.now()) {
    const seen = rows.get(client.id)?.seen || {};
    seen[event] = now;
    rows.delete(client.id);
    rows.set(client.id, { ...client, seen, lastSeen: now });
    dirty = true;
    prune(now);
  }
  return { record, flush, list(now = Date.now()) { prune(now); return [...rows.values()].reverse(); } };
}
let active;
function current() {
  if (!active) {
    active = inventory();
    setInterval(() => { active.list(); active.flush(); }, 30000).unref();
    process.once('exit', () => active.flush());
  }
  return active;
}
function observe(req, res, route) {
  if (!AUTH_TOKEN) return;
  const client = metadata(req.headers, route);
  if (!client) return;
  res.once('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) current().record(client);
  });
}
function handleClients(req, res) {
  if (!AUTH_TOKEN) return error(res, 'Configure full-token authentication to use client inventory', 403);
  res.setHeader('Cache-Control', 'no-store');
  json(res, { clients: current().list() });
}
module.exports = { handleClients, observe, inventory, metadata };
