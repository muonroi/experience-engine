'use strict';

const fs = require('node:fs');
const path = require('node:path');
const manager = require('../.experience/client-manager');
const remote = require('../.experience/remote-client');
const dir = path.join(require('node:os').homedir(), '.experience');
const target = require('../package.json').version;

function rows(clients) {
  const time = t => t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '—';
  return clients.map(c => ({
    Device: c.name, ID: c.id.slice(0, 8), Version: c.version,
    Release: manager.newer(target, c.version) ? 'Behind' : manager.newer(c.version, target) ? 'Ahead' : 'Current',
    Auto: c.auto ? 'On' : 'Off', Update: c.result, 'Last seen': time(c.lastSeen),
    PreToolUse: time(c.seen.pre), PostToolUse: time(c.seen.post),
    Prompt: time(c.seen.prompt), Brief: time(c.seen.brief), Recall: time(c.seen.recall),
  }));
}

function render(clients) {
  const data = rows(clients);
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const header = Object.keys(data[0] || {}).map(k => '<th>' + esc(k) + '</th>').join('');
  const body = data.map(row => '<tr>' + Object.entries(row).map(([key, value]) => {
    const status = ['Release', 'Update'].includes(key);
    const tone = ['Behind', 'failed', 'rolled-back', 'manual'].includes(value) ? 'warn' : 'ok';
    return '<td>' + (status ? '<b class="' + tone + '">' + esc(value) + '</b>' : esc(value)) + '</td>';
  }).join('') + '</tr>').join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Experience Engine · Clients</title><style>
*{box-sizing:border-box}body{margin:0;background:#f5f7fa;color:#132535;font:15px system-ui}
main{max-width:1600px;margin:auto;padding:5vw 4vw}small{color:#087363;letter-spacing:.15em;font-weight:700}h1{font-size:34px;margin:12px 0}
p{color:#53657a}section,div{border:1px solid #d8e0e8;background:white;border-radius:12px;overflow:auto}
section{display:flex;gap:6vw;padding:20px 24px;margin:28px 0 16px}strong{display:block;font-size:28px}
table{border-collapse:collapse;text-align:left;width:100%;font-size:13px;white-space:nowrap;font-variant-numeric:tabular-nums}
td,th{padding:16px 12px;border-bottom:1px solid #ebeff4}th{background:#ecf2f6}b{padding:4px 8px;border-radius:8px;font-weight:600}
.ok{background:#def7ec;color:#116450}.warn{background:#fff0ce;color:#89450b}article{padding:30px}</style>
<main><small>EXPERIENCE ENGINE</small><h1>Managed clients</h1>
<p>Snapshot · ${new Date().toISOString()} · Compared with CLI v${target}</p>
<section><span>Devices<strong>${data.length}</strong></span><span>Behind<strong>${data.filter(r => r.Release === 'Behind').length}</strong></span>
<span>Auto-update<strong>${data.filter(r => r.Auto === 'On').length}</strong></span></section>
<div>${data.length ? '<table><thead><tr>' + header + '</tr></thead><tbody>' + body + '</tbody></table>' :
    '<article>No managed clients have reported yet. Run a tool in a managed session.</article>'}</div>
<p>All times in UTC. A dash means no successful request observed. Idle, cached or filtered hooks may be silent.</p></main></html>`;
}

async function main(args) {
  const [cmd, action, arg] = args;
  if (cmd === 'client') {
    if (action && action !== 'status') await manager.manage(action, dir);
    const { id, name, version, auto, result, lastCheck } = manager.state(dir);
    const agents = require('../.experience/src/agent-hooks').status(path.dirname(dir));
    console.log(JSON.stringify({ id, name, version, auto, result, lastCheck, agents }, null, 2));
    return;
  }
  const { clients } = await remote.requestJson('GET', '/api/clients', undefined);
  if (!Array.isArray(clients)) throw new Error('Unavailable inventory');
  if (action === '--html' && arg) {
    fs.writeFileSync(arg, render(clients), { mode: 0o600, flag: 'wx' });
    console.log('Saved ' + arg);
  } else if (action === '--json') console.log(JSON.stringify(clients));
  else if (!action) {
    console.log('Managed clients · UTC · CLI v' + target + ' · — means not observed');
    console.table(rows(clients));
  } else throw new Error('Use clients [--json | --html FILE]');
}
if (require.main === module) main(process.argv.slice(2)).catch(err => {
  console.error('Client command failed (' + (err.status || err.code || 'check installation, connection and permissions') + ')');
  process.exitCode = 1;
});
module.exports = { rows, render };
