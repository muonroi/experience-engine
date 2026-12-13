'use strict';

// Local opt-in adapter for repositories with an eight-column decision ledger.
// No ledger prose, commands, or user messages are copied to the client store.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const hash = value => createHash('sha256').update(value).digest('hex');
const RULES = 'shipd-verify/docs/HARD_RULES.md';
const DAY = 86400000;
const MAX = 8 * 1024 * 1024;
const LEDGER = 'refunit/DECISIONS.tsv';
const store = () => path.join(os.homedir(), '.experience', 'decision-cases');

function read(file, limit) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid evidence file');
  return fs.readFileSync(file, 'utf8');
}

function save(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function rootOf(cwd) {
  let dir = fs.realpathSync(cwd);
  while (!fs.existsSync(path.join(dir, '.git'))) {
    if (dir === path.dirname(dir)) throw new Error('No worktree');
    dir = path.dirname(dir);
  }
  return dir;
}

function identity(root) {
  // Git's own parser handles linked worktrees, comments and multiple remotes.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  const url = execFileSync('git', ['config', '--local', '--no-includes', '--get-all', 'remote.origin.url'],
    { cwd: root, env, timeout: 300, maxBuffer: 4096, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const m = /^(?:https:\/\/(?:[^/\s@]+@)?|ssh:\/\/git@|git@)(github\.com)[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i.exec(url);
  if (!m) throw new Error('Expected one GitHub origin');
  return m.slice(1).join('/').toLowerCase();
}

function source(root, rel) {
  const file = path.resolve(root, rel);
  if (!file.startsWith(root + path.sep) || fs.realpathSync(file) !== file) throw new Error('Untrusted path');
  return read(file, MAX);
}

function rowsOf(text) {
  const [header, ...lines] = text.split(/\r?\n/);
  if (!/^id\tdate_utc\tdecision\tmeasured_basis/.test(header) || header.split('\t').length !== 8) {
    throw new Error('Unexpected ledger schema');
  }
  const rows = new Map();
  for (const line of lines) {
    const fields = line.split('\t');
    const [id, , claim, basis, refs, missing] = fields;
    if (!/^X\d{1,9}$/.test(id)) continue;
    if (rows.has(id) || fields.length !== 8) {
      rows.set(id, null); // ambiguous keys are never evidence
    } else rows.set(id, { id, date: fields[1], claim, basis, refs, missing, condition: fields[6], status: fields[7], digest: hash(line) });
  }
  return rows;
}

// Propose a reversal only with a shared artifact and explicit back-reference.
// A follow-up table is evidence of work, never automatic proof of coverage.
function mine(text) {
  const rows = rowsOf(text);
  const previous = new Map();
  const waiting = new Map();
  const candidates = [];
  for (const row of rows.values()) {
    if (!row) continue;
    const { claim, basis, refs, missing } = row;
    if (/\bnot a solve\b/i.test(claim) && /test\.sh base/i.test(claim) &&
        /\bfail(?:ed|s)?\b/i.test(claim) && /container/i.test(basis)) {
      for (const id of new Set(refs.match(/\bX\d+\b/g) || [])) {
        const old = previous.get(id);
        if (!old || !/\breduced suite\b/i.test(old.claim) || !/\bA SOLVE\b/.test(old.claim) ||
            /not a solve/i.test(old.claim) || !old.basis.trim()) continue;
        const patches = old.claim.match(/\b[a-f0-9]{8,40}\b/gi) || [];
        const shared = patches.filter(p => new RegExp('\\b' + p + '\\b').test(claim));
        if (new Set(shared).size === 1) candidates.push({ kind: 'base-regression', old, row });
      }
    }
    const count = claim.match(/\b(\d{1,5}) survivors?\b/i);
    if (count && /\bUNMEASURED\b/.test(claim) && /reading/i.test(claim)) {
      const table = missing.match(/\b[\w-]+\.tsv\b/i)?.[0];
      if (table) waiting.set(table, waiting.has(table) ? null : { old: row, expected: Number(count[1]) });
    }
    if (count && /measured in containers/i.test(claim) && /\bEVIDENCE=YES\b/i.test(claim)) {
      for (const key of new Set(basis.match(/\b[\w-]+\.tsv\b/gi) || [])) {
        const pending = waiting.get(key);
        if (!pending || pending.old === row) continue;
        candidates.push({ kind: 'coverage-review', ...pending, row, reported: Number(count[1]) });
      }
    }
    previous.set(row.id, row);
  }
  return candidates;
}

function inspect(root, task) {
  if (!/^challenges\/[a-zA-Z0-9][\w-]*$/.test(task)) throw new Error('Expected challenges/<task>');
  const origin = identity(root);
  const rules = source(root, RULES);
  if (!/^- E15 CONTAINER EVIDENCE FROM SUB-AGENTS:/m.test(rules) ||
      !/^- E16 NO DECISION WITHOUT A BASIS:/m.test(rules)) throw new Error('Missing evidence rules');
  const ruleDigest = hash(rules);
  const cases = mine(source(root, task + '/' + LEDGER)).map(({ old, row, ...facts }) => {
    const key = hash(JSON.stringify([1, root, origin, task, ruleDigest, old.digest, row.digest, facts]));
    return { ...facts, from: old.id, to: row.id, key };
  });
  return { origin, task, cases };
}

function review(root, task, keys) {
  const report = inspect(root, task);
  const observe = keys.includes('--observe');
  keys = keys.filter(k => k !== '--observe');
  if (!keys.length || keys.some(k => !report.cases.some(c => c.key === k))) throw new Error('Review current source first');
  // One task per worktree. Rebinding invalidates pending checks for the old scope.
  save(path.join(store(), hash(root) + '.json'), { task, keys, observe, until: Date.now() + 30 * DAY, revision: randomUUID() });
}

function gapKind(claim) {
  // A retrospective mentioning an old gap may actually report its resolution.
  const opening = claim.slice(0, 320);
  if (!/\b(?:UNMEASURED|NOT MEASURED)\b/i.test(opening) ||
      /\b(?:now measured|already measured|have been measured)\b/i.test(opening)) return '';
  if (/\bCORRECTION\b/i.test(opening)) return 'inputs';
  if (/\bE15\b/i.test(opening)) return 'behavior';
  return '';
}

// A literal row is an intent until it can be joined back to the ledger.
// Keep a fingerprint of the first 48 characters after the generated timestamp.
function openReference(text) {
  const matches = [...text.matchAll(/\[\s*"(X\d{1,9})",\s*D,\s*"(?:\("\s*\+\s*T\s*\+\s*"\)\s*)?([^\n]{48,4096}?)"OPEN"\s*\]/g)];
  if (matches.length !== 1) return null;
  const [, id, body] = matches[0];
  const claim = body.split('",')[0];
  if (claim.length < 48 || !gapKind(claim)) return null;
  return { id, prefix: hash(claim.slice(0, 48)) };
}

function restoreReference(root, task, ref, now) {
  if (!ref || now < ref.at || now - ref.at >= 6 * 3600000) return '';
  const rows = rowsOf(source(root, task + '/' + LEDGER));
  const row = rows.get(ref.id);
  if (!row || row.status !== 'OPEN' || !row.missing.trim() || /^(?:nothing|none|n\/a)$/i.test(row.missing) ||
      hash(row.claim.replace(/^\([\dT:Z-]+\)\s*/, '').slice(0, 48)) !== ref.prefix ||
      !gapKind(row.claim)) return '';
  let later = false;
  for (const entry of rows.values()) {
    if (entry === row) later = true;
    else if (later && entry?.status === 'CLOSED' && (entry.refs.match(/\bX\d+\b/g) || []).includes(row.id)) return '';
  }
  const check = gapKind(row.claim) === 'behavior'
    ? 'Match each behavior claim to its own isolated run. A general suite may not exercise the specific scenario.'
    : 'Match the tested input to the current revision before reusing earlier results.';
  return '[' + row.id + '] Recheck not_measured and later evidence in ' + task + '/' + LEDGER + '. ' + check;
}

function intent(root, cwd, task, tool, input) {
  const folder = path.join(root, task);
  let text;
  if (tool === 'Write' || tool === 'Edit') {
    if (typeof input.file_path !== 'string') return null;
    const file = path.resolve(cwd, input.file_path);
    if (!file.startsWith(folder + path.sep)) return null;
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) return null;
    if (fs.existsSync(file) && fs.realpathSync(file) !== file) return null;
    if (/^PREPRESS_CHECKLIST(?:_[\w.-]+)?\.md$/i.test(path.basename(file)) && tool === 'Write') return 'prepress';
    if (file !== path.join(folder, LEDGER)) return null;
    text = tool === 'Write' ? input.content : input.new_string;
  } else if (tool === 'Bash') {
    text = input.command;
    if (typeof text !== 'string' || text.length > 65536) return null;
    // Recognize literal append targets only. No command evaluation.
    const target = text.match(/(?:>>\s*["']?|\bopen\(\s*["'])([\w./-]*refunit\/DECISIONS\.tsv)(?:["']\s*,\s*["']a["']|["']?(?=\s|$))/);
    if (!target || target[0].startsWith('open') && !/["']a["']$/.test(target[0])) return null;
    const changes = [...text.matchAll(/(?:^|[;&|\n])\s*cd\s+([^;&|\n]+)/g)];
    if (changes.length > 1) return null;
    const dir = changes.length ? changes[0][1].trim() : '.';
    if (!/^[\w./-]+$/.test(dir) || path.resolve(cwd, dir, target[1]) !== path.join(folder, LEDGER)) return null;
    const ref = openReference(text);
    if (ref) return ref;
  } else return null;
  if (typeof text !== 'string' || text.length > 65536 ||
      /\b(?:UNMEASURED|NO-BASIS|NOT VERIFIED|NOT A SOLVE)\b/i.test(text)) return null;
  // A release decision reusing results on a changed artifact needs a narrower
  // prompt than an unsupported claim about a passing solver.
  if (/\bdecision:\s*(?:adopt|freeze|submit|release)\b[^\n]{0,180}\b(?:submit|freeze|release)\b/i.test(text) &&
      /\b(?:not re-?run on|not tested on|not re-?tested on)\b/i.test(text)) return 'release-gap';
  if (/\b(?:a solve|solved|passes all)\b/i.test(text) && /\breduced suite\b/i.test(text) &&
      !/test\.sh base|base suite passed/i.test(text)) return 'base-regression';
  if (/\b(?:survivors?|variants?|behavio[u]?r)\b/i.test(text) &&
      /\b(?:reading only|code reading|from reading|by reading|readings?, not runs?|no state run|not run|unrun)\b/i.test(text) &&
      !/\bEVIDENCE=YES\b/i.test(text)) return 'coverage-review';
  return null;
}

// P2 only handles a literal, complete append. A pending measurement is not
// itself a reason to interrupt. Require a selected replacement and recent work
// on that exact revision before surfacing the reviewed regression case.
const WINDOW = 15 * 60000;

function selection(root, cwd, task, text) {
  if (typeof text !== 'string' || text.length > 65536 || !text.includes('DECISIONS.tsv')) return null;
  const m = text.match(/^\s*(?:cd\s+([\w./-]+)\s*(?:;|&&)\s*)?printf\s+'([^'\n%]{1,8192})'\s*>>\s*([\w./-]+)(?=\s*(?:;|$))/);
  if (!m || path.resolve(cwd, m[1] || '.', m[3]) !== path.join(root, task, LEDGER)) return null;
  const cols = m[2].replace(/\\n$/, '').split(/\\t|\t/);
  const [id, date, claim, basis, , gap, , status] = cols;
  if (cols.length !== 8 || !/^X\d{1,9}$/.test(id) || !/^\d{4}-\d\d-\d\d$/.test(date) ||
      status !== 'ACTIVE' || !/^MEASURED\b/i.test(basis) ||
      /\b(?:defer\w*|hold|blocked|no-basis|unmeasured|do not|not yet|reject\w*)\b/i.test(claim)) return null;
  const pair = claim.toLowerCase().match(/^(r\d{1,5}[a-z]?)\b.{0,90}?\b(r\d{1,5}[a-z]?)\b.{0,50}\bas (?:the )?candidate test\b/);
  if (!pair || pair[1] === pair[2] || /\b(?:not|never|maybe|consider\w*|would|might|could|if|instead of)\b|\?/.test(pair[0]) ||
      !new RegExp('\\b' + pair[1] + '\\b', 'i').test(basis) ||
      !new RegExp('^solve rate on ' + pair[1] + '(?:[;, ]|$)', 'i').test(gap)) return null;
  return { target: hash(pair[1]), previous: hash(pair[2]) };
}

function selectionGoal(text) {
  if (typeof text !== 'string' || text.length > 1200) return '';
  const value = text.normalize('NFC').toLowerCase();
  if (/\?|không|chưa|đừng|khoan|tạm dừng|\b(?:no|not|never|stop|hold|status|avoid|blind)\b|don't/.test(value)) return '';
  const goal = value.match(/^(?:hãy |please )?(?:choose|select|adopt|chọn|chốt)\s+(?:patch|revision|bản vá)\s+(r\d{1,5}[a-z]?)\b/);
  return goal ? hash(goal[1]) : '';
}

// Observe work on result files, never infer that a test passed. Accept the
// bound task or Claude's own session scratchpad. No shell evaluation.
function resultActivity(root, task, id, cwd, cmd) {
  if (typeof cmd !== 'string' || cmd.length > 8192 || /\n|<<|>>|^\s*echo\b/.test(cmd)) return null;
  const scratch = '/tmp/claude-' + process.getuid?.() + '/' + root.replace(/[^a-zA-Z0-9]/g, '-') + '/' + id + '/scratchpad';
  const vars = new Map();
  const folder = path.join(root, task);
  function resolve(file) {
    const literal = file.replace(/^\$(\w+)\//, (_, name) => (vars.get(name) || '?') + '/');
    if (!/^[\w./-]+$/.test(literal) || literal.includes('..')) return '';
    const full = path.resolve(cwd, literal);
    return full === folder || full.startsWith(folder + '/') || full === scratch || full.startsWith(scratch + '/') ? full : '';
  }
  let pair;
  let scope;
  for (const part of cmd.split(';')) {
    const op = part.trim();
    const set = op.match(/^(\w+)=([\w./$-]+)$/);
    if (set) {
      vars.set(set[1], resolve(set[2]));
      continue;
    }
    if (/^cd\b/.test(op)) return null;
    const diff = op.match(/^diff\s+(\S+)\s+(\S+)(?=\s|$)/);
    if (diff) {
      const name = /^(.*\/test_patch_[\w-]+_)(r\d{1,5}[a-z]?)\.diff$/i;
      const left = resolve(diff[1]).match(name);
      const right = resolve(diff[2]).match(name);
      if (!left || !right || left[1] !== right[1]) return null;
      scope = left[1].startsWith(scratch + '/') ? 'scratch' : 'task';
      pair = [left[2], right[2]].map(x => hash(x.toLowerCase()));
    }
    const readResult = op.match(/^(?:cat|head|tail|awk)\s+(?:[^|]*\s)?([\w./$-]+\/results\.tsv)(?=\s|$)/);
    if (!readResult) continue;
    const file = resolve(readResult[1]);
    const sourceScope = file.startsWith(scratch + '/') ? 'scratch' : 'task';
    if (scope && scope !== sourceScope) return null;
    const rev = file.match(/\/(?:jr-)?(r\d{1,5}[a-z]?)\/(?:out\/)?results\.tsv$/i);
    if (rev) return { target: hash(rev[1].toLowerCase()), pair, scope: sourceScope };
  }
  return pair ? { pair, scope, target: '' } : null;
}

function joinActivity(earlier, later) {
  if (later?.target && !later.pair && earlier?.pair && earlier.scope === later.scope && !earlier.target) {
    return { ...later, pair: earlier.pair };
  }
  return later;
}

function recentActivity(root, task, data, now, dismissed) {
  const lines = transcriptTail(root, data);
  const completed = new Set();
  let latest;
  for (let i = lines.length - 1; i >= 0 && completed.size < 32; i--) {
    const line = lines[i];
    if (!line) continue;
    if (line.length > 1048576) break;
    const event = JSON.parse(line);
    if (event.sessionId !== data.session_id || event.isSidechain || event.agentId) continue;
    const ts = Date.parse(event.timestamp);
    if (!(ts > Math.max(now - WINDOW, dismissed) && ts <= now)) continue;
    const blocks = event.message?.content;
    // Claude also records background completions as user messages. Never
    // grant this exception based on a tag inside user-controlled text.
    if (event.type === 'user' && event.promptSource === 'system' &&
        event.turnOrigin === 'task_notification') continue;
    if (event.type === 'user' && !event.isMeta) {
      if (!Array.isArray(blocks) || !blocks.some(b => b.type === 'tool_result')) break;
      for (const b of blocks) if (b.type === 'tool_result' && b.is_error === false) completed.add(b.tool_use_id);
    }
    if (event.type !== 'assistant' || !Array.isArray(blocks) || !path.isAbsolute(event.cwd || '')) continue;
    for (const b of blocks) {
      if (b.type !== 'tool_use' || b.name !== 'Bash' || !b.id || !completed.has(b.id)) continue;
      const activity = resultActivity(root, task, data.session_id, event.cwd, b.input?.command);
      if (!activity) continue;
      if (latest) return joinActivity(activity, latest);
      if (activity.pair) return activity;
      latest = activity;
    }
  }
  return latest;
}

function render(c, action) {
  const ref = '[' + c.from + ' → ' + c.to + ']';
  if (action === 'selection-gap') {
    return ref + ' A partial pass once reversed on the full check. The selected patch still lists solve rate as pending. Keep the suite result separate and measure solver runs on that patch before treating it as ready.';
  }
  if (action === 'release-gap') {
    return ref + ' A partial pass once reversed on the full check. This decision mentions a check not repeated on the selected version. Identify the changed input and recheck it, or explicitly defer the claim.';
  }
  if (c.kind === 'base-regression') {
    return ref + ' A reduced-suite pass was overturned by a base failure. Check test.sh base on the same patch before calling a solve.';
  }
  return ref + ' A code review left ' + c.expected + ' variants pending. A later run reported ' + c.reported +
    '. Reconcile IDs against isolated runs. Keep unsupported behavior claims UNMEASURED.';
}

function dismiss(root, ticket) {
  if (!/^[a-f0-9]{24}$/.test(ticket)) throw new Error('Invalid ticket');
  const file = path.join(store(), ticket + '.pending');
  if (!fs.existsSync(file)) {
    const extra = path.join(store(), ticket + '.continuity');
    const saved = JSON.parse(read(extra, 4096));
    if (saved.scope !== hash(root)) throw new Error('Different worktree');
    save(extra, { scope: saved.scope, dismissed: saved.key });
    return;
  }
  const state = JSON.parse(read(file, 8192));
  if (state.scope !== hash(root)) throw new Error('Different worktree');
  // Acknowledgement retires this reminder. It never validates the decision.
  save(file, { ...state, checks: {}, ref: null, queued: false, context: {}, dismissed: Date.now() });
}

// Recover a ledger append made before the hook was installed or outside the
// narrow pre-action patterns. Only the current main session can supply proof.
function transcriptTail(root, data) {
  const id = data.session_id;
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return [];
  const dir = path.join(os.homedir(), '.claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  const file = path.join(dir, id + '.jsonl');
  if ((data.transcript_path && data.transcript_path !== file) || !fs.existsSync(file) ||
      fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) return [];
  const fd = fs.openSync(file, 'r');
  let tail;
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - MAX);
    const buf = Buffer.alloc(size - start);
    const length = fs.readSync(fd, buf, 0, buf.length, start);
    tail = buf.toString('utf8', 0, length).split('\n');
    if (start) tail.shift();
  } finally { fs.closeSync(fd); }

  return tail;
}

function sessionHandoff(root, task, data, now, dismissed) {
  const id = data.session_id;
  const tail = transcriptTail(root, data);
  if (!tail.length) return '';
  const entries = rowsOf(source(root, task + '/' + LEDGER));
  // Never revive a stale row underneath a newer decision by another role.
  const row = [...entries.values()].at(-1);
  if (!row || !['OPEN', 'ACTIVE', 'NO-BASIS'].includes(row.status) ||
      !/^\d{4}-\d\d-\d\d$/.test(row.date) || row.claim.length < 32 ||
      !row.missing.trim() || /^(?:none|nothing|n\/a|-)$/i.test(row.missing.trim())) return '';
  const completed = new Set();
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    if (line.length > 1048576 || (!line.includes('tool_result') && !line.includes('DECISIONS.tsv'))) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(event.timestamp);
    if (event.sessionId !== id || event.isSidechain || event.agentId ||
        !(ts > Math.max(dismissed, now - DAY) && ts <= now) ||
        !Array.isArray(event.message?.content)) continue;
    for (const block of event.message.content) {
      if (event.type === 'user' && block.type === 'tool_result' && block.is_error === false) {
        completed.add(block.tool_use_id);
      }
      if (event.type !== 'assistant' || block.type !== 'tool_use' || block.name !== 'Bash' ||
          !block.id || !completed.has(block.id) || !path.isAbsolute(event.cwd || '')) continue;
      const cmd = block.input?.command;
      if (typeof cmd !== 'string' || cmd.length > 65536) continue;
      const append = cmd.match(/>>\s*["']?([\w./-]*refunit\/DECISIONS\.tsv)["']?(?=\s|;|$)/);
      if (!append || !cmd.includes(row.claim.slice(0, 32)) || !cmd.includes(row.date) ||
          !new RegExp('\\b' + row.id + '\\b').test(cmd)) continue;
      const prefix = cmd.slice(0, append.index);
      if (!/\bprintf\s/.test(prefix)) continue;
      const changes = [...prefix.matchAll(/(?:^|[;&|\n])\s*cd\s+([^;&|\n]+)/g)];
      const cwd = changes.length ? changes[0][1].trim() : '.';
      if (changes.length > 1 || !/^[\w./-]+$/.test(cwd) ||
          path.resolve(event.cwd, cwd, append[1]) !== path.join(root, task, LEDGER)) continue;
      // Never copy ledger prose or arbitrary command fragments into context.
      const gaps = [];
      if (/solve rate|solver runs?/i.test(row.missing)) gaps.push('solver runs and solve rate');
      if (/\btrees?\b/i.test(row.missing)) gaps.push('results on the candidate trees');
      if (/verdict|grounding|grading/i.test(row.missing)) gaps.push('review verdicts');
      if (/container|re-measure/i.test(row.missing)) gaps.push('independent container measurements');
      const next = gaps.length ? 'Verify ' + gaps.join(' and ') + '.' : 'Verify the outstanding measurements in column 6.';
      const condition = /revert/i.test(row.condition) ? ' Check the rollback condition in column 7.' : '';
      return '[' + row.id + ' ' + row.status + '] ' + task + '/' + LEDGER +
        ' — read the decision and measured basis in columns 3–4 before continuing. ' + next + condition;
    }
  }
  return '';
}

function standardGuidance(data, tool, input, delivery) {
  try {
    if (!data.session_id || !data.cwd || data.agent_id || data.agent_type || data.isSidechain ||
        !fs.existsSync(store())) return '';
    const resume = data.hook_event_name === 'SessionStart' && ['compact', 'resume'].includes(data.source);
    const prompt = data.hook_event_name === 'UserPromptSubmit';
    if (!resume && !prompt && data.hook_event_name !== 'PreToolUse') return '';
    const root = rootOf(data.cwd);
    const file = path.join(store(), hash(root) + '.json');
    if (!fs.existsSync(file)) return '';
    const binding = JSON.parse(read(file, 8192));
    const now = Date.now();
    if (!(binding.until > now)) return '';
    const ticket = hash(JSON.stringify([root, binding.revision, data.session_id])).slice(0, 24);
    const state = path.join(store(), ticket + '.pending');
    const { context = {}, checks, seen, restored, ref, events = [], queued = false, dismissed = 0 } = fs.existsSync(state)
      ? JSON.parse(read(state, 8192)) : { checks: {}, seen: {}, restored: 0, ref: null };
    // This project's independent evidence policy is armed only by its own
    // scoped reminder entrypoint. Never turn an AGY poll into a new session.
    const policy = binding.observe === true && fs.existsSync(path.join(__dirname, 'evidence-rules.js'))
      ? require('./evidence-rules') : null;
    let compactBoundary = false;
    if (delivery === 'consume' && !queued) {
      if (binding.continuity && policy && (ref || Object.keys(checks).length) && data.session_id.startsWith('agy:')) {
        compactBoundary = require('./decision-continuity').advanced(store(), ticket, data.session_id.slice(4));
      }
      if (!compactBoundary) return policy?.consume(root, store(), data.session_id) || '';
    }
    if (resume && delivery !== 'consume' && policy) {
      try { policy.resume(root, store(), data.session_id); }
      catch { /* Optional policy state must not suppress a decision handoff. */ }
    }
    // These are timing signals, never judgments of a mistake or its remedy.
    // Only consider a reminder after this session touched a bound decision.
    function record(kind) {
      if (binding.observe === true) {
        events.push([now, kind]);
        if (events.length > 64) events.shift();
      }
    }
    function saveContext(next) {
      save(state, { scope: hash(root), checks, seen, restored, ref, events, queued, dismissed, context: next });
    }
    if (prompt) {
      if (binding.observe === true) {
        const folder = path.join(root, binding.task);
        const goal = data.cwd === root || data.cwd === folder || data.cwd.startsWith(folder + '/')
          ? selectionGoal(input) : '';
        if (goal || context.goal || context.activity) saveContext(goal ? { goal, at: now } : {});
      }
      if (binding.observe !== true || !events.length || typeof input !== 'string' || input.length > 1200) return '';
      const last = events.at(-1);
      if (last[1] === 'owner_signal' && now - last[0] < 60000) return '';
      const touch = events.slice().reverse().find(e => e[1] !== 'owner_signal');
      if (!touch || now < touch[0] || now - touch[0] >= DAY) return '';
      const text = input.normalize('NFC').toLowerCase();
      if (!/(?:nhớ|nhắc|quên|đọc lại|đo lại|phải đo|cần đo|đọc code\s*!=|remember|forgot|recheck|re-read)/u.test(text) ||
          !/(?:\be1[456]\b|hard\s*rule|số liệu|đo đạc|bằng chứng|căn cứ|evidence|measurements?)/u.test(text)) return '';
      if (!inspect(root, binding.task).cases.some(c => binding.keys.includes(c.key))) return '';
      record('owner_signal');
      save(state, { scope: hash(root), checks, seen, restored, ref, events, queued, dismissed });
      return '';
    }
    let action = resume ? null : intent(root, data.cwd, binding.task, tool, input);
    if (!action && !resume && binding.observe === true && tool === 'Bash') {
      const choice = selection(root, data.cwd, binding.task, input.command);
      if (choice) {
        const active = ts => ts > Math.max(now - WINDOW, dismissed) && ts <= now;
        const activity = delivery === 'defer'
          ? active(context.activityAt) && context.activity
          : recentActivity(root, binding.task, data, now, dismissed);
        if (activity?.target === choice.target &&
            (activity.pair?.includes(choice.previous) && activity.pair.includes(choice.target) ||
             active(context.at) && context.goal === choice.target)) action = 'selection-gap';
      } else if (delivery === 'defer') {
        const activity = resultActivity(root, binding.task, data.session_id, data.cwd, input.command);
        if (activity) {
          const joined = context.activityAt > now - WINDOW && context.activityAt <= now
            ? joinActivity(context.activity, activity) : activity;
          saveContext({ ...context, activity: joined, activityAt: joined === activity ? now : context.activityAt });
        }
      }
    }
    const recover = resume && delivery === 'claude' && binding.observe === true;
    if (!resume && !action) {
      return policy?.publication(root, store(), data.session_id, data.cwd, tool, input, delivery) || '';
    }
    if (resume && (!recover && !ref && !Object.keys(checks).length || !compactBoundary && now - restored < 300000)) return '';
    const { cases } = inspect(root, binding.task);
    const eligible = cases.filter(c => binding.keys.includes(c.key));
    if (!eligible.length) return '';
    if (action && typeof action === 'object') {
      record('open_intent');
      save(state, { scope: hash(root), checks, seen, restored: 0, ref: { ...action, at: now }, events, queued: queued || delivery === 'defer', dismissed });
      return '';
    }
    const correction = resume ? restoreReference(root, binding.task, ref, now) : '';
    let handoff = '';
    if (recover) {
      try { handoff = sessionHandoff(root, binding.task, data, now, dismissed); }
      catch { /* An unavailable transcript must not suppress a saved check. */ }
    }
    const selected = eligible.filter(c => {
      const age = now - seen[c.key];
      if (resume) return checks[c.key] && age >= 0 && age < DAY;
      return (action === 'prepress' || action === c.kind || (action === 'release-gap' || action === 'selection-gap') && c.kind === 'base-regression') &&
        !(age >= 0 && age < 30 * 60000);
    }).slice(-2);
    if (!selected.length && !correction && !handoff) return '';
    if (!resume) for (const c of selected) {
      checks[c.key] = action;
      seen[c.key] = now;
    }
    record(delivery === 'defer' ? 'queued' : handoff ? 'handoff_attempt' : resume ? 'restore_attempt' : 'hint_attempt');
    save(state, { scope: hash(root), checks, seen, restored: resume ? now : 0, ref: resume ? null : ref, events, queued: delivery === 'defer', dismissed });
    if (delivery === 'defer') return '';
    return (handoff ? '[EE · decision handoff] ' : resume ? '[EE · pending checks from an earlier attempt] ' : '[EE · before this decision] ') +
      RULES + ' E15–E16\n' + [handoff, correction, ...selected.map(c => render(c, checks[c.key]))].filter(Boolean).join('\n') +
      '\nRecord the measured basis or mark NO-BASIS and ask the owner. [check ' + ticket + ']';
  } catch { return ''; } // Optional local evidence must never break an agent hook.
}

function guidance(data, tool, input, delivery = '') {
  if (!data || data.isSubagent || data.parentConversationId || data.agentId || data.agentType) return '';
  const prior = standardGuidance(data, tool, input, delivery);
  if (prior || !data?.session_id || !data.cwd || data.agent_id || data.agent_type ||
      data.isSidechain || data.isSubagent || data.parentConversationId ||
      data.hook_event_name === 'UserPromptSubmit') return prior;
  try {
    if (!fs.existsSync(store())) return '';
    const root = rootOf(data.cwd);
    const file = path.join(store(), hash(root) + '.json');
    if (!fs.existsSync(file)) return '';
    const binding = JSON.parse(read(file,8192));
    if (!binding.continuity || !binding.observe || !(binding.until > Date.now())) return '';
    return require('./decision-continuity').guide({ root, binding, data, tool, input, delivery });
  } catch { return ''; }
}

module.exports = { mine, inspect, review, guidance, dismiss,
  local: { hash, read, save, source, rowsOf, store, RULES, LEDGER, identity } };

if (require.main === module) {
  try {
    const [command, task, ...keys] = process.argv.slice(2);
    const root = rootOf(process.cwd());
    if (command === 'scan') console.log(JSON.stringify(inspect(root, task), null, 2));
    else if (command === 'continuity') require('./decision-continuity').enable(root, task, keys);
    else if (command === 'review') review(root, task, keys);
    else if (command === 'dismiss') dismiss(root, task);
    else if (command === 'disable') fs.rmSync(path.join(store(), hash(root) + '.json'), { force: true });
    else throw new Error('Invalid command');
  } catch {
    console.error('Check the worktree, evidence and review keys. Usage: scan challenges/<task> | review challenges/<task> <key>... | continuity challenges/<task> [--agy-remote|--off] | dismiss <ticket> | disable');
    process.exitCode = 1;
  }
}
