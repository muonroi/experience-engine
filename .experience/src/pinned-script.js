'use strict';

const { checkout } = require('./project-scope');

// A mixed inspection command need not describe a single repository. Recover
// only an independent, literal final script when the client already started
// in that exact checkout. Never evaluate shell input or infer a variable's value.
function inspectionPrefix(text) {
  if (!text) return true;
  // Ignore quoted arguments, but reject incomplete quoting, substitutions,
  // comments, control flow and remote or directory-changing commands.
  const plain = text.replace(/'[^']*'|"[^"$\\\x60]*"/g, 'ARG').replace(/2>&1(?=\s|[;|]|$)/g, ' ');
  if (/['"#(){}<>\\\x60&]|[|][|]|\.\.\/|\b(?:cd|pushd|popd|ssh|scp|rsync|chroot|eval|exec|source|sudo|env)\b|(?:^|\s)-C(?:\s|$)/.test(plain)) return false;
  return plain.split(/[;|]/).every(segment => {
    const command = segment.trim().replace(/^(?:[A-Za-z_]\w*=\S+\s+)+/, '');
    // A standalone child shell running a script cannot change the parent
    // cwd. Its opaque arguments supply no evidence for the final action.
    if (/^(?:bash|sh)\s+\$[A-Za-z_]\w*\/[\w-]+\.sh\s+ARG$/.test(command)) return true;
    return /^(?:date|df|free|uptime|nvidia-smi|ps|tail|head|cat|echo|printf|wc|ls|grep|rg|sed|cut|awk|sort|uniq|tr)(?:\s|$)/.test(command) ||
      /^[A-Za-z_]\w*=\S+$/.test(command);
  });
}

function identify(tool, input, meta) {
  if (meta?.lang && String(meta.lang).toLowerCase() !== 'python') return null;
  if (!/^(Bash|Shell)$/.test(tool) || input?.file_path || input?.path) return null;
  const cmd = input?.command || input?.cmd;
  if (typeof cmd !== 'string' || cmd.length > 16384 || !cmd.includes('.py') || /[\r\n\0]/.test(cmd)) return null;
  const pin = checkout(meta);
  if (!pin || pin.root !== meta.cwd || !/^\/[\w./-]+$/.test(pin.root)) return null;
  const marker = 'cd ' + pin.root;
  const index = cmd.lastIndexOf(marker);
  if (index < 0) return null;
  const prefix = cmd.slice(0, index).trim();
  if (prefix && (prefix.length < 2 || !prefix.endsWith(';') || !inspectionPrefix(prefix.slice(0, -1)))) return null;
  const suffix = cmd.slice(index + marker.length).trim();
  const match = /^(?:;|&&)\s*python3?\s+((?:\.?[\w-]+\/)*[a-zA-Z_][\w-]*\.py)(?:\s+[\w][\w.-]*)*(?:\s*\|\s*cut\s+-[cb]\d+-\d*)?$/.exec(suffix);
  if (!match) return null;
  const name = match[1].split('/').pop().slice(0, -3);
  if (name.length > 64) return null;
  return {
    query: '[tool:' + tool + '] running Python script ' + name.replace(/[_-]+/g, ' '),
    filePath: pin.root + '/' + match[1],
  };
}

function queryFor(tool, input, meta) {
  return identify(tool, input, meta)?.query || null;
}

module.exports = { identify, queryFor };
