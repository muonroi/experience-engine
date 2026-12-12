'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const manager = require('../.experience/client-manager');
const init = require('../bin/init');
const { metadata, inventory } = require('../api/handlers/clients');
const { rows, render } = require('../bin/clients');
const root = path.resolve(__dirname, '..');
const version = require('../package.json').version;

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-managed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function client(t) {
  const dir = temp(t);
  for (const file of manager.inventory(init)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(root, '.experience', file), path.join(dir, file));
  }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverBaseUrl: 'http://localhost:1', version: 'thin-client' }));
  fs.appendFileSync(path.join(dir, 'interceptor.js'), '\n// earlier distribution\n');
  manager.register(dir, '0.8.2', { clientName: 'lab', autoUpdate: true }, init);
  return dir;
}

test('checksum, stable versions, names and immutable full-server boundary', async t => {
  const bytes = Buffer.from('fixture');
  const checksum = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
  manager.verify(bytes, checksum);
  assert.throws(() => manager.verify(Buffer.from('different'), checksum), /checksum/);
  assert.equal(manager.newer('0.10.1', '0.9.2'), true);
  for (const v of ['0.8.2', '0.9.2-beta', '0.9.2', 'latest']) assert.equal(manager.newer(v, '0.9.2'), false);
  assert.throws(() => init.parseArgs(['--client-name', 'bad/name']));
  const dir = client(t);
  fs.writeFileSync(path.join(dir, 'experience-core.js'), '');
  await assert.rejects(manager.manage('update', dir), /thin client/);
});

test('update and manual rollback preserve client ID, config and unrelated state', async t => {
  const dir = client(t);
  const before = manager.state(dir);
  const file = path.join(dir, 'config.json');
  const config = fs.readFileSync(file);
  fs.writeFileSync(path.join(dir, 'local-note'), 'keep');
  manager.activate(dir, root, version);
  assert.equal(manager.state(dir).version, version);
  assert.equal(manager.state(dir).id, before.id);
  assert.throws(() => manager.activate(dir, root, version), /Unexpected/);
  await manager.manage('rollback', dir);
  assert.equal(manager.state(dir).version, '0.8.2');
  assert.equal(manager.state(dir).auto, false);
  assert.deepEqual(manager.state(dir).files, before.files);
  assert.match(fs.readFileSync(path.join(dir, 'interceptor.js'), 'utf8'), /earlier distribution/);
  assert.deepEqual(fs.readFileSync(file), config);
  assert.equal(fs.readFileSync(path.join(dir, 'local-note'), 'utf8'), 'keep');
});

test('failed post-install smoke restores previous files, local edits block replacement', t => {
  const dir = client(t);
  assert.throws(() => manager.activate(dir, root, version, () => { throw new Error('smoke'); }), /smoke/);
  assert.equal(manager.state(dir).result, 'rolled-back');
  const file = path.join(dir, 'interceptor.js');
  assert.match(fs.readFileSync(file, 'utf8'), /earlier distribution/);
  fs.appendFileSync(file, '// my changes');
  assert.throws(() => manager.activate(dir, root, version), /changed/);
  assert.match(fs.readFileSync(file, 'utf8'), /my changes/);
});

test('opt-out, concurrency and check interval suppress redundant fetches', async t => {
  const dir = client(t);
  const previous = global.fetch;
  t.after(() => { global.fetch = previous; });
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return { ok: true, json: async () => ({ name: '@muonroi/experience-engine', version: '0.8.2' }) };
  };
  await manager.manage('disable', dir);
  await manager.manage('--background', dir);
  assert.equal(calls, 0);
  await manager.manage('enable', dir);
  fs.writeFileSync(path.join(dir, '.update-lock'), '');
  await assert.rejects(manager.manage('--background', dir), { code: 'EEXIST' });
  fs.unlinkSync(path.join(dir, '.update-lock'));
  await manager.manage('--background', dir);
  await manager.manage('--background', dir);
  assert.equal(calls, 1);
  assert.equal(manager.state(dir).result, 'checked');
  global.fetch = async () => { throw new Error('offline'); };
  await assert.rejects(manager.manage('update', dir), /offline/);
  assert.equal(manager.state(dir).result, 'failed');
  assert.equal(manager.state(dir).version, '0.8.2');
});

test('inventory persists only allowed fields and separates prompt and tool hooks', async t => {
  const dir = client(t);
  await manager.manage('disable', dir);
  const headers = Object.fromEntries(Object.entries(manager.headers(dir, '/api/intercept')).map(([k,v]) => [k.toLowerCase(), v]));
  headers.authorization = 'sensitive-fixture';
  headers['x-ee-client-event'] = 'pre';
  const file = path.join(dir, 'seen.json');
  const db = inventory(file);
  const now = Date.now();
  db.record(metadata(headers, '/api/intercept'), now);
  headers['x-ee-client-event'] = 'prompt';
  db.record(metadata(headers, '/api/intercept'), now + 1);
  db.record(metadata(headers, '/api/posttool'), now + 2);
  assert.equal(metadata(headers, '/unrelated'), null);
  assert.equal(metadata({ ...headers, 'x-ee-client-name': '<bad>' }, '/api/posttool'), null);
  db.flush();
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /sensitive-fixture|authorization/);
  const list = inventory(file).list();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].seen, { pre: now, prompt: now + 1, post: now + 2 });
  assert.equal(rows(list)[0].Brief, '—');
  assert.match(render(list), /Behind/);
  assert.doesNotMatch(render([{ ...list[0], name: '<script>' }]), /<script>/);
  for (let i = 0; i < 510; i++) db.record({ id: String(i), event: 'post' }, now);
  assert.equal(db.list().length, 500);
  assert.equal(db.list(now + 91 * 86400000).length, 0);
});
