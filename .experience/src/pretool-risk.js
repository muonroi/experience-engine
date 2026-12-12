'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const TTL = 5 * 60 * 1000;

// Only strip well-known references. Never interpret or execute shell input.
// Leave substitutions, redirects, background jobs and ambiguous syntax intact.
function complexShell(text) {
  return /[$][(]|[\x60<>]|(?:^|[^&])&(?:[^&]|$)/.test(text);
}

function referenceOnly(part, allowRemote = true) {
  if (complexShell(part)) return false;
  if (/^(?:node(?:\.exe)?\s+)?["']?(?:[^\s"']*[/\\])?exp-(?:recall|feedback)\.js["']?(?:\s|$)/i.test(part)) return true;
  if (/^(?:cd|pwd|cat|head|tail|ls|echo|printf|grep|rg|wc|less|more|stat|sort|uniq|diff)(?:\s|$)/.test(part)) {
    return !/--pre(?:=|\s)|--exec(?:=|\s)/.test(part);
  }
  if (/^git\s+(?:status|log|show|diff|blame|ls-files|add|commit)(?:\s|$)/.test(part)) return true;
  if (/^node\s+--test(?:\s|$)/.test(part)) return true;
  if (/^sed\s+-n\s+['"]?[\d,$;p ]+['"]?(?:\s|$)/.test(part)) return true;
  const remote = allowRemote && part.match(/^ssh\s+[\w.@:-]+\s+(['"])([^'"]+)\1$/);
  return !!remote && referenceOnly(remote[2].trim(), false);
}

// A quoted data block written by cat cannot execute its body. Keep both the
// destination and any subsequent commands. Shell/SSH here-docs are executable.
function withoutDataBlocks(text) {
  if (!text.includes('<<')) return text;
  const rows = text.split('\n');
  for (let i = 0; i < rows.length; i++) {
    const start = rows[i].match(/^\s*cat\s+(?:>>?\s*[^\s;&|<>]+\s+)?<<\s*(['"])(\w+)\1\s*$/);
    if (!start) continue;
    const end = rows.indexOf(start[2], i + 1);
    if (end < 0) break;
    rows.fill('', i + 1, end + 1);
    i = end;
  }
  return rows.join('\n');
}

function actionText(command) {
  const text = withoutDataBlocks(String(command || '').trim());
  const parts = text.split(/&&|\|\|?|;|\n/).map(p => p.trim()).filter(Boolean);
  const actions = parts.filter(p => !referenceOnly(p));
  if (!actions.length) return '';
  // A cwd can identify the target of an otherwise opaque action.
  return parts.filter(p => /^cd\s/.test(p) || !referenceOnly(p)).join(' && ');
}

// A marker contains no command, project, topic or session data. Exclusive create
// lets simultaneous hook processes agree on the first reminder in a window.
function claimReminder({ dir, session, cwd, tool, topic, action }) {
  if (!session || !cwd || !action || /\brm\s+-\S*[rf]|--force\b|reset\s+--hard|drop\s+table|\btruncate\b/i.test(action)) return true;
  const key = createHash('sha256').update(JSON.stringify([session, cwd, tool, topic, action])).digest('hex');
  const file = path.join(dir, key);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const previous = fs.statSync(file, { throwIfNoEntry: false });
    // The filesystem can timestamp a concurrent create a fraction of a ms
    // after Date.now(). It belongs to the current window too.
    if (previous && Math.abs(now - previous.mtimeMs) < TTL) return false;
    if (previous) fs.unlinkSync(file);
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    // Only walk our own directory after a new reminder, never on normal calls.
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{64}$/.test(name) || name === key) continue;
      const old = path.join(dir, name);
      const info = fs.statSync(old, { throwIfNoEntry: false });
      if (info && now - info.mtimeMs >= TTL) fs.unlinkSync(old);
    }
    return true;
  } catch (error) {
    // Missing/unwritable cache must not silence a warning.
    return error.code !== 'EEXIST' || error.path !== file;
  }
}

module.exports = { actionText, claimReminder, complexShell };
