'use strict';

// Local Shipd policy, independent of retrieval. Only the two explicit, trusted
// entrypoints enable a session. Never select an executable from a hook payload.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const hash = data => createHash('sha256').update(data).digest('hex');
const period = 30 * 60000;
const brief = 'HARD_RULES.md applies. E14 independently remeasure partner findings. E15 behavior needs an isolated run. E16 cite measured numbers and sources or log NO-BASIS and ask. Label claims in CHANNEL.md and replies.';
const advice = {
  E14: 'E14 Independently remeasure partner findings before deciding. Until then label REPORTED BY <partner>, NOT VERIFIED. Reconcile disagreements with both raw outputs.',
  E15: 'E15 Check sub-agent behavior claims in an isolated, offline challenge container with the platform test mode and input hashes. Reading alone is UNMEASURED.',
  E16: 'E16 Cite measured numbers and source rows or files in the ledger and reply. Without a basis, log NO-BASIS, missing measurement and cost, then ask before committing.',
};
const prefix = '[EE · evidence] ';

function location(root, store, session) {
  return path.join(store, hash(JSON.stringify([root, session])) + '.rules');
}
function load(file) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid policy state');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function save(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Validate the project checker before execution. Keep checking on quiet turns.
// Only structured issue identifiers can enter the agent's context.
function issues(root, pin) {
  const script = path.join(root, 'shipd-verify/decision_basis_check.py');
  const failures = [];
  const until = Date.now() + 3200;
  try {
    if (fs.realpathSync(script) !== script || hash(fs.readFileSync(script)) !== pin) throw Error();
    const base = path.join(root, 'challenges');
    let markers = 0;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(base, entry.name);
      const marker = path.join(dir, 'refunit/BASIS_CHECK_FROM');
      if (!fs.existsSync(marker)) continue;
      const ledger = path.join(dir, 'refunit/DECISIONS.tsv');
      if (!/^[\w.-]+$/.test(entry.name) || fs.realpathSync(marker) !== marker ||
          fs.realpathSync(ledger) !== ledger || !fs.statSync(ledger).isFile()) throw Error();
      const after = fs.readFileSync(marker, 'utf8').trim();
      if (!/^[a-z]+\d+$/i.test(after) || Date.now() >= until) throw Error();
      markers++;
      const result = spawnSync('python3', ['-I', script, dir, '--after-id', after, '--quiet'],
        { cwd: root, timeout: Math.max(1, until - Date.now()), encoding: 'utf8', maxBuffer: 16384 });
      const text = result.stdout || '';
      if (result.status === 0 && text.includes('every one states a basis')) continue;
      const count = text.match(/(\d+) FLAG\(S\)/);
      if (result.status !== 1 || !count) throw Error();
      const ids = text.match(/\b[A-Za-z]{1,5}\d{1,12}\((?:E14|E16|SHAPE)\)/g) || [];
      failures.push(entry.name + ' ' + count[1] + ' FLAG ' + ids.slice(0, 10).join(', '));
    }
    if (!markers) throw Error();
  } catch { failures.push('Decision basis check unavailable. Verify the checker, marker and ledger.'); }
  return failures.sort().join(' | ').slice(0, 720);
}

function topic(text, writing = false) {
  if (typeof text !== 'string' || text.length > (writing ? 65536 : 1600)) return '';
  const value = text.normalize('NFC').toLowerCase().trim();
  if (value.startsWith('<') || /\b(?:no-basis|unmeasured|not verified|not measured|estimate|reading only)\b/.test(value)) return '';
  if (writing && /\b(?:measured|re-measured|evidence=yes)\b/.test(value)) return '';
  if (/\b(?:partner|gemini|second agent)\b|đối tác/.test(value) &&
      /\b(?:verify|confirm\w*|pass\w*|fail\w*|adopt|accept|result\w*|measure\w*)\b|kết quả|xác nhận|đo lại/.test(value)) return 'E14';
  if (/\b(?:sub-?agent|worker|refuter)\b/.test(value) &&
      /\b(?:behavio[u]?r|pass\w*|fail\w*|test\w*|patch|solver)\b|hành vi/.test(value)) return 'E15';
  if (/\b(?:adopt|freeze|submit|release|approve|recommend|start a paid run)\b|chốt|gửi bài|quyết định/.test(value) &&
      /\b(?:patch|candidate|submission|revision|paid|test|solver|release)\b|bản vá|phương án|phiên bản/.test(value) &&
      !/\b(?:no|not|never|stop|status|defer|hold|pending)\b|chưa|không|đừng|\?/.test(value)) return 'E16';
  return '';
}

function due(at, now) { return !at || now < at || now - at >= period; }

// AGY 1.5.30 can send cwd="" and workspacePaths=[] for a resumed session.
// Only the direct, same-user native parent can supply a missing workspace.
// The hook process itself may be running from an unrelated directory.
function nativeParent() {
  if (process.platform !== 'linux' || process.ppid <= 1) return null;
  const proc = '/proc/' + process.ppid;
  const home = os.homedir();
  const owner = path.dirname(fs.realpathSync(path.join(home, '.experience')));
  const executable = path.join(owner, '.local/bin/agy');
  const image = fs.statSync(proc + '/exe');
  const installed = fs.lstatSync(executable);
  if (!installed.isFile() || (installed.mode & 0o022) !== 0 || installed.uid !== process.getuid() ||
      fs.statSync(proc).uid !== process.getuid() || installed.dev !== image.dev || installed.ino !== image.ino ||
      fs.readlinkSync(proc + '/exe') !== executable) return null;
  const args = fs.readFileSync(proc + '/cmdline', 'utf8').split('\0');
  return { home, args, cwd: fs.realpathSync(proc + '/cwd'), trusted: true };
}

function agyWorkspace(data, parent = nativeParent, allowChild = false) {
  try {
    const paths = data.workspacePaths;
    if (!Array.isArray(paths)) return '';
    if (paths.length === 1 && typeof paths[0] === 'string' && path.isAbsolute(paths[0])) {
      const root = fs.realpathSync(paths[0]);
      const cwd = data.cwd ? fs.realpathSync(data.cwd) : root;
      return cwd === root || (allowChild && cwd.startsWith(root + path.sep)) ? root : '';
    }
    const id = data.conversationId;
    if (paths.length || data.cwd !== '' || typeof id !== 'string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ||
        typeof data.artifactDirectoryPath !== 'string' || !path.isAbsolute(data.artifactDirectoryPath)) return '';
    const identity = parent();
    if (!identity?.trusted || !path.isAbsolute(identity.cwd)) return '';
    const { args, home, cwd } = identity;
    const selectors = args.filter(a => ['--conversation', '--resume', '-r'].includes(a));
    if (selectors.length !== 1 || args[args.indexOf(selectors[0]) + 1] !== id) return '';
    const brain = fs.realpathSync(path.join(home, '.gemini/antigravity-cli/brain'));
    const artifact = path.join(brain, id);
    if (fs.realpathSync(data.artifactDirectoryPath) !== artifact || !fs.statSync(artifact).isDirectory()) return '';
    return fs.realpathSync(cwd);
  } catch { return ''; }
}

function turn(root, store, data, pin, now = Date.now()) {
  const agy = data.hookEventName === 'PreInvocation';
  const id = agy ? data.conversationId : data.session_id;
  const prompt = agy ? data.lastUserInput : data.prompt || data.user_prompt;
  const current = agy ? agyWorkspace(data, nativeParent, true) : data.cwd;
  if (typeof id !== 'string' || !id || !current || data.isSubagent || data.isSidechain ||
      data.agent_id || data.agent_type || data.parentConversationId || data.agentId || data.agentType ||
      /\bblind (?:review|judge|auditor)|đánh giá mù/i.test(prompt || '')) return '';
  if (agy ? data.invocationNum !== 0 || current !== root : data.hook_event_name !== 'UserPromptSubmit') return '';
  const cwd = fs.realpathSync(current);
  if (cwd !== root && !cwd.startsWith(root + path.sep)) return '';
  const file = location(root, store, agy ? 'agy:' + id : id);
  const state = load(file) || { seen: {} };
  const problem = issues(root, pin);
  const digest = problem ? hash(problem) : '';
  const hints = [];
  if (problem && (state.issue !== digest || due(state.warned, now))) {
    hints.push(problem + (problem.includes('FLAG') ? '. Check flagged rows and append a correction with evidence or NO-BASIS.' : ''));
    state.warned = now;
  }
  state.issue = digest;
  const automated = typeof prompt === 'string' && /^\s*</.test(prompt);
  const kind = topic(prompt);
  if (!automated && (!state.started || state.resume)) {
    hints.push(brief);
    state.started = now;
    state.resume = false;
  }
  if (kind && due(state.seen[kind], now)) {
    hints.push(advice[kind]);
    state.seen[kind] = now;
  }
  state.checked = now;
  save(file, state);
  return hints.length ? prefix + hints.join('\n') : '';
}

function resume(root, store, id) {
  const file = location(root, store, id);
  const state = load(file);
  if (state) save(file, { ...state, resume: true, warned: 0 });
}

// Parse only literal targets and complete heredocs. No shell expansion, no
// process environment, no searching for redirects inside arbitrary bodies.
function channelText(channel, cwd, command) {
  if (typeof command !== 'string' || command.length > 65536) return '';
  const single = command.match(/^\s*(?:cd\s+([\w./-]+)\s*(?:;|&&)\s*)?(?:printf|echo|cat)\s+([^;\n]*?)>>\s*["']?([\w./-]+)["']?(?=\s|;|$)/);
  if (single) return path.resolve(cwd, single[1] || '.', single[3]) === channel ? command : '';
  const lines = command.split(/\r?\n/);
  const bodies = [];
  let variable = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const literal = line.match(/^([A-Za-z_]\w*)=(["']?)(\/[\w./-]+)\2$/);
    if (literal && literal[3] === channel) {
      variable = '"$' + literal[1] + '"';
      continue;
    }
    const stamp = line.match(/^([A-Za-z_]\w*)=\$\(date (?:-u )?\+[%a-zA-Z0-9:_-]+\)$/);
    if (stamp) {
      if (variable === '"$' + stamp[1] + '"') return '';
      continue;
    }
    const header = line.match(/^cat\s+>>\s*(\S+)\s+<<\s*(['"]?)([A-Za-z_]\w*)\2$/);
    if (!header || (header[1] !== variable && header[1] !== channel)) return '';
    const start = ++i;
    while (i < lines.length && lines[i] !== header[3]) i++;
    if (i === lines.length) return '';
    bodies.push(lines.slice(start, i).join('\n'));
  }
  return bodies.join('\n');
}

// Restrict opportunistic tool hints to literal, scoped channel publication.
// P2 owns the ledger route and keeps priority over these reminders.
function publication(root, store, id, cwd, tool, input, delivery) {
  const channel = path.join(root, '.planning/agent-channel/CHANNEL.md');
  let text;
  if (tool === 'Bash' && typeof input.command === 'string' && input.command.length <= 65536) {
    text = channelText(channel, cwd, input.command);
  } else if (['Edit', 'Write'].includes(tool) && typeof input.file_path === 'string' &&
      path.resolve(cwd, input.file_path) === channel) {
    text = tool === 'Edit' ? input.new_string : input.content;
  } else return '';
  if (fs.existsSync(channel) && fs.realpathSync(channel) !== channel) return '';
  const kind = topic(text, true);
  if (!kind) return '';
  const file = location(root, store, id);
  const state = load(file);
  const now = Date.now();
  if (!state || now < state.checked || now - state.checked >= 86400000 || !due(state.seen[kind], now)) return '';
  state.seen[kind] = now;
  if (delivery === 'defer') state.pending = { kind, at: now };
  save(file, state);
  return delivery === 'defer' ? '' : prefix + advice[kind];
}

function consume(root, store, id) {
  const file = location(root, store, id);
  const state = load(file);
  if (!state?.pending) return '';
  const { kind, at } = state.pending;
  delete state.pending;
  save(file, state);
  return !due(at, Date.now()) && Object.hasOwn(advice, kind) ? prefix + advice[kind] : '';
}

// A timestamp proves adapter execution only. Never count it as delivery.
function pulse(root, store, session, event) {
  const file = location(root, store, session);
  if (!fs.existsSync(file)) {
    const binding = load(path.join(store, hash(root) + '.json'));
    if (!binding || binding.observe !== true || !(binding.until > Date.now())) return;
  }
  const stamp = file + '.pulse';
  const previous = load(stamp) || {};
  if (['SessionStart', 'PreInvocation', 'PostToolUse'].includes(event)) {
    save(stamp, { ...previous, [event]: Date.now() });
  }
}

module.exports = { agyWorkspace, turn, publication, resume, consume, pulse, channelText, topic };

if (require.main === module) {
  try {
    const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
    const root = fs.realpathSync(process.argv[2]);
    const text = turn(root, path.join(os.homedir(), '.experience/decision-cases'), payload, process.argv[3]);
    const result = payload.hookEventName === 'PreInvocation'
      ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
      : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
    process.stdout.write(JSON.stringify(text ? result : {}));
  } catch { process.stdout.write('{}'); }
}
