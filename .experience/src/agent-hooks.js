'use strict';

// Read configuration from disk. Never execute discovered agents or hook commands.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const nativeFile = home => path.join(home, '.gemini/config/hooks.json');
const codexFile = home => path.join(home, '.codex/config.toml');
const nativeEvents = ['SessionStart', 'PreInvocation', 'PostToolUse'];

function readObject(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected JSON object');
    return data;
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // AGY profiles can point at a shared hooks.json. Keep the link itself intact.
  if (fs.lstatSync(file, { throwIfNoEntry: false })) file = fs.realpathSync(file);
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const section = /^[ \t]*\[features\][ \t]*(?:#.*)?\r?$/m;
function codexConfig(home, enable = false) {
  const file = codexFile(home);
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const header = section.exec(text);
  const body = header ? text.slice(header.index + header[0].length).split(/^[ \t]*\[/m)[0] : '';
  const flag = /^[ \t]*(?:codex_)?hooks\s*=\s*(true|false)\s*(?:#.*)?$/m.exec(body)
    || /^[ \t]*features\.(?:codex_)?hooks\s*=\s*(true|false)\s*(?:#.*)?$/m.exec(text);
  if (flag) return flag[1] === 'true' ? 'enabled' : 'disabled';
  if (/^[ \t]*(?:codex_)?hooks\s*=/m.test(body) ||
      /^[ \t]*(?:features\s*=|features\.(?:codex_)?hooks\s*=)/m.test(text)) return 'conflict';
  if (enable) {
    const line = '\ncodex_hooks = true';
    writeFile(file, header ? text.replace(section, '$&' + line) : text + '\n[features]' + line + '\n');
  }
  return 'incomplete';
}

function commands(group, event) {
  const entries = group?.[event];
  if (!Array.isArray(entries)) return [];
  return entries.flatMap(e => Array.isArray(e?.hooks) ? e.hooks : [e])
    .filter(h => h?.type === 'command' && typeof h.command === 'string' && h.disabled !== true)
    .map(h => h.command.replace(/\\/g, '/'));
}

function nativeGroup(cfg) {
  return Object.keys(cfg).find(key => key === 'ee-native' || key === 'ee-shipd-decisions' ||
    nativeEvents.some(event => commands(cfg[key], event).some(cmd => cmd.includes('/agy-decision.js'))));
}

function detectNative(home) {
  if (fs.existsSync(path.join(home, '.gemini/antigravity-cli'))) return true;
  const dirs = [path.join(home, '.local/bin'), ...(process.env.PATH || '').split(path.delimiter)];
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  if (dirs.some(dir => dir && names.some(name => {
    try {
      const file = path.join(dir, name);
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  }))) return true;
  const cfg = readObject(nativeFile(home));
  return !!nativeGroup(cfg) || Object.values(cfg).some(g => Array.isArray(g?.PreInvocation));
}

function quote(value) {
  if (process.platform === 'win32') return '"' + value.replace(/\\/g, '/') + '"';
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function registerNative(home, dir) {
  const file = nativeFile(home);
  const cfg = readObject(file);
  if (nativeGroup(cfg)) return;
  const script = path.join(dir, 'src/agy-decision.js');
  fs.accessSync(script, fs.constants.R_OK);
  const command = quote(process.execPath) + ' ' + quote(script);
  const hook = { type: 'command', command, timeout: 3 };
  cfg['ee-native'] = {
    SessionStart: [{ ...hook, command: command + ' --project-brief' }],
    PreInvocation: [hook],
    PostToolUse: [{ matcher: 'run_command|write_file|edit_file', hooks: [hook] }],
  };
  writeFile(file, JSON.stringify(cfg, null, 2) + '\n');
}

function references(command, file) {
  // Profiles may share a runtime symlink but register its canonical path.
  const variants = [file];
  try { variants.push(fs.realpathSync(file)); } catch { /* missing runtime */ }
  return variants.some(value => {
    const target = value.replace(/\\/g, '/');
    const tokens = [quote(value), '"' + target + '"'];
    if (!/\s/.test(target)) tokens.push(target);
    return tokens.some(token => command.endsWith(' ' + token) || command.includes(' ' + token + ' '));
  });
}

function inspect(home, agent) {
  const native = agent === 'agy';
  const file = native ? nativeFile(home) : path.join(home, agent === 'codex' ? '.codex/hooks.json' : '.claude/settings.json');
  const cfg = readObject(file);
  const key = native && nativeGroup(cfg);
  if (native && !key) return 'missing';
  const group = native ? cfg[key] : cfg.hooks;
  if (cfg.disableAllHooks || group?.disabled === true || group?.enabled === false) return 'disabled';
  const scripts = native ? Object.fromEntries(nativeEvents.map(e => [e, 'src/agy-decision.js'])) : {
    SessionStart: 'interceptor-session.js', PreToolUse: 'interceptor.js', PostToolUse: 'interceptor-post.js',
    UserPromptSubmit: 'interceptor-prompt.js', Stop: 'stop-extractor.js',
  };
  let found = 0;
  for (const [event, script] of Object.entries(scripts)) {
    const file = path.join(home, '.experience', script);
    if (!commands(group, event).some(cmd => references(cmd, file))) continue;
    if (!fs.existsSync(file)) return 'incomplete';
    found++;
  }
  if (!found) return native ? 'conflict' : 'missing';
  if (found !== Object.keys(scripts).length) return 'incomplete';
  if (native) {
    for (const dep of ['src/decision-experience.js', 'src/evidence-rules.js', 'remote-client.js', 'source-meta-enrich.js']) {
      if (!fs.existsSync(path.join(home, '.experience', dep))) return 'incomplete';
    }
  }
  if (agent === 'codex') {
    const state = codexConfig(home);
    if (state !== 'enabled') return state;
  }
  return 'registered';
}

function status(home) {
  return Object.fromEntries(['claude', 'codex', 'agy'].map(agent => {
    try { return [agent, inspect(home, agent)]; } catch { return [agent, 'invalid']; }
  }));
}

module.exports = { detectNative, registerNative, codexConfig, status };
