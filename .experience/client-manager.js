'use strict';

// Standalone: the installed hook must work without the npm checkout.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { Script } = require('node:vm');
const home = path.join(require('node:os').homedir(), '.experience');
const pkg = '@muonroi/experience-engine';
const registry = 'https://registry.npmjs.org/';
const meta = 'managed-client.json';
const day = 86400000;
const validVersion = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const state = dir => read(path.join(dir, meta));

function write(file, data, mode = 0o600) {
  const tmp = file + '.' + crypto.randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}
function save(dir, data) { write(path.join(dir, meta), JSON.stringify(data)); }

function inventory(init) {
  return [...init.THIN_CLIENT_FILES, ...init.THIN_SAFE_SRC.map(f => 'src/' + f),
    ...init.THIN_CLIENT_TOOLS.map(f => 'tools/' + f)];
}
function target(dir, file) {
  if (!/^(?:(?:src|tools)\/)?[a-zA-Z0-9][\w.-]*$/.test(file) ||
      /(?:\.json|\.log|\.jsonl)$/i.test(file)) throw new Error('Invalid managed path');
  const dest = path.join(dir, file);
  for (const p of [path.dirname(dest), dest]) {
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Managed path is a link');
  }
  return dest;
}
function hashes(dir, files) {
  return Object.fromEntries(files.map(f => [f, digest(fs.readFileSync(target(dir, f)))]));
}
function register(dir, version, opts, init) {
  const previous = fs.existsSync(path.join(dir, meta)) ? state(dir) : {};
  const id = previous.id || crypto.randomBytes(12).toString('hex');
  save(dir, { id, name: opts.clientName || previous.name || 'ee-' + id.slice(0, 8),
    version, auto: opts.autoUpdate ?? previous.auto ?? false, lastCheck: 0, result: 'installed',
    files: hashes(dir, inventory(init)) });
}

function newer(next, current) {
  if (!validVersion.test(next) || !validVersion.test(current)) return false;
  const a = next.split('.').map(Number), b = current.split('.').map(Number);
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
}

function headers(dir, route) {
  if (!fs.existsSync(path.join(dir, meta))) return {};
  const c = state(dir);
  if (c.auto && Date.now() - c.lastCheck >= day && /^\/api\/(?:intercept|project-brief|posttool|recall)$/.test(route)) {
    schedule(dir);
  }
  return { 'X-EE-Client-Id': c.id, 'X-EE-Client-Name': c.name, 'X-EE-Client-Version': c.version,
    'X-EE-Client-Auto': c.auto ? 'on' : 'off', 'X-EE-Client-Result': c.result };
}

function schedule(dir) {
  const stamp = path.join(dir, '.check-scheduled');
  try {
    const old = fs.statSync(stamp, { throwIfNoEntry: false });
    if (old && Date.now() - old.mtimeMs < 3600000) return;
    if (old) fs.unlinkSync(stamp);
    fs.writeFileSync(stamp, '', { flag: 'wx' });
    const child = spawn(process.execPath, [path.join(dir, 'client-manager.js'), '--background'], {
      detached: true, windowsHide: true, cwd: dir, stdio: 'ignore',
    });
    child.on('error', () => {}).unref();
  } catch { /* Contention or a read-only home must not block hooks. */ }
}

async function download(info) {
  const url = registry + pkg + '/-/experience-engine-' + info.version + '.tgz';
  if (info.name !== pkg || !validVersion.test(info.version) || info.dist?.tarball !== url ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(info.dist?.integrity)) throw new Error('Invalid npm metadata');
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error('Package unavailable');
  const data = Buffer.from(await res.arrayBuffer());
  verify(data, info.dist.integrity);
  return data;
}
function verify(data, integrity) {
  if ('sha512-' + crypto.createHash('sha512').update(data).digest('base64') !== integrity) {
    throw new Error('Package checksum mismatch');
  }
}
function unpack(dir, data) {
  // Only the verified local tarball. No lifecycle scripts or dependency downloads.
  const tgz = path.join(dir, 'release.tgz');
  write(tgz, data);
  write(path.join(dir, 'package.json'), '{"private":true}');
  const bin = path.dirname(process.execPath);
  const args = ['install', '--prefix', dir, '--ignore-scripts', '--offline', '--no-audit',
    '--no-fund', '--no-package-lock', '--no-bin-links', tgz];
  const win = process.platform === 'win32';
  if (win) args.unshift(path.join(bin, 'node_modules/npm/bin/npm-cli.js'));
  execFileSync(win ? process.execPath : path.join(bin, 'npm'), args,
    { cwd: dir, stdio: 'ignore', timeout: 60000, windowsHide: true });
  return path.join(dir, 'node_modules', pkg);
}

function validate(dir, files) {
  for (const [f, hash] of Object.entries(files)) {
    const data = fs.readFileSync(target(dir, f));
    if (digest(data) !== hash) throw new Error('Managed file changed, run init to reconcile');
    if (f.endsWith('.js')) new Script(data.toString('utf8'), { filename: f });
  }
}
function copySet(from, to, files) {
  for (const f of Object.keys(files)) {
    const src = target(from, f);
    write(target(to, f), fs.readFileSync(src), fs.statSync(src).mode & 0o777);
  }
}
function smoke(dir) {
  execFileSync(process.execPath, ['-e', "require('./remote-client');require('./src/tool-outcome');require('./src/pretool-risk');require('./client-manager')"],
    { cwd: dir, timeout: 10000, stdio: 'ignore', windowsHide: true });
}
function restore(dir, backup) {
  const previous = state(backup);
  validate(backup, previous.files);
  copySet(backup, dir, previous.files);
  for (const f of previous.added || []) fs.rmSync(target(dir, f), { force: true });
  delete previous.added;
  validate(dir, previous.files);
  save(dir, { ...previous, auto: false, result: 'rolled-back', lastCheck: Date.now() });
  fs.rmSync(path.join(dir, '.applying'), { force: true });
}
function activate(dir, root, version, check = smoke) {
  const c = state(dir);
  const manifest = read(path.join(root, 'package.json'));
  if (manifest.name !== pkg || manifest.version !== version || !newer(version, c.version)) {
    throw new Error('Unexpected package or version');
  }
  const source = path.join(root, '.experience');
  const files = hashes(source, inventory(require(path.join(root, 'bin/init.js'))));
  if (Object.keys(c.files).some(f => !files[f])) throw new Error('File removal requires manual init');
  const added = Object.keys(files).filter(f => !c.files[f]);
  if (added.some(f => fs.existsSync(target(dir, f)))) throw new Error('Unmanaged file conflict');
  validate(source, files);
  smoke(source);
  validate(dir, c.files);
  const backup = fs.mkdtempSync(path.join(dir, 'client-rollback-'));
  copySet(dir, backup, c.files);
  save(backup, { ...c, added });
  validate(backup, c.files);
  write(path.join(dir, '.applying'), path.basename(backup));
  try {
    copySet(source, dir, files);
    validate(dir, files);
    check(dir);
    save(dir, { ...c, files, version, backup: path.basename(backup), result: 'updated', lastCheck: Date.now() });
    fs.unlinkSync(path.join(dir, '.applying'));
  } catch (err) {
    restore(dir, backup);
    throw err;
  }
}

async function manage(action, dir = home) {
  const config = read(path.join(dir, 'config.json'));
  if (config.version !== 'thin-client' || !config.serverBaseUrl || fs.existsSync(path.join(dir, 'experience-core.js'))) {
    throw new Error('Expected a remote thin client');
  }
  const lock = path.join(dir, '.update-lock');
  const old = fs.statSync(lock, { throwIfNoEntry: false });
  if (old && Date.now() - old.mtimeMs > 300000) fs.unlinkSync(lock);
  fs.writeFileSync(lock, '', { flag: 'wx' });
  let temp;
  try {
    const c = state(dir);
    const marker = path.join(dir, '.applying');
    const pending = fs.existsSync(marker);
    if (pending || action === 'rollback') {
      const name = pending ? fs.readFileSync(marker, 'utf8') : c.backup;
      if (!/^client-rollback-[a-zA-Z0-9]+$/.test(name)) throw new Error('No rollback available');
      if (!pending) validate(dir, c.files);
      return restore(dir, path.join(dir, name));
    }
    if (action === 'enable' || action === 'disable') {
      return save(dir, { ...c, auto: action === 'enable' });
    }
    if (action === '--background' && (!c.auto || Date.now() - c.lastCheck < day)) return;
    if (!['--background', 'update'].includes(action)) throw new Error('Unknown client action');
    const res = await fetch(registry + '@muonroi%2fexperience-engine/latest',
      { redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error('Registry unavailable');
    const info = await res.json();
    if (info.name !== pkg || !validVersion.test(info.version)) throw new Error('Invalid registry version');
    if (!newer(info.version, c.version)) return save(dir, { ...c, lastCheck: Date.now(), result: 'checked' });
    if (info.version.split('.')[0] !== c.version.split('.')[0]) {
      return save(dir, { ...c, lastCheck: Date.now(), result: 'manual' });
    }
    temp = fs.mkdtempSync(path.join(dir, '.incoming-'));
    const root = unpack(temp, await download(info));
    activate(dir, root, info.version);
  } catch (err) {
    const c = state(dir);
    if (c.result !== 'rolled-back' && ['--background', 'update'].includes(action)) {
      save(dir, { ...c, result: 'failed', lastCheck: Date.now() });
    }
    throw err;
  } finally {
    fs.rmSync(lock, { force: true });
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}
module.exports = { register, state, headers, manage, activate, newer, verify, unpack, inventory };
if (require.main === module && process.argv[2] === '--background') {
  manage('--background').catch(() => { process.exitCode = 1; });
}
