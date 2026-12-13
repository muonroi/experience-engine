'use strict';

// Local only. A reviewed worktree can issue a scoped check. Only Codex's own
// developer messages count as receipts. A shell exit cannot close a check.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { createHash, randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const DAY = 86400000;
const hash = v => createHash('sha256').update(v).digest('hex');
const store = () => path.join(os.homedir(), '.experience/decision-cases');
const sessions = () => path.join(os.homedir(), '.codex/sessions');
const valid = id => typeof id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
const advice = {
  delivery: 'docs/decision-experience.md — Count only recorded developer context. Separate hook attempts, receipts and explicit application. A keyword warning alone does not show model delivery.',
  outcomes: 'docs/recall-quality.md — Pair pre/post by scope, runtime, session and tool-use ID. Check input hashes and leave text-only Codex Bash outcomes unknown.',
};

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomBytes(8).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function read(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 16384) throw Error('Invalid state');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function pin(root) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  if (!fs.existsSync(path.join(root,'.git'))) throw Error('Missing checkout');
  const origin = execFileSync('git', ['config','--local','--no-includes','--get-all','remote.origin.url'],
    { cwd:root, env, stdio:'pipe', timeout:400, maxBuffer:4096, encoding:'utf8' }).trim();
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:)muonroi\/experience-engine(?:\.git)?$/i.test(origin)) throw Error('Different repository');
  const hashes = ['recall-quality','decision-experience'].map(name => {
    const file = path.join(root,'docs',name+'.md');
    if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile() || fs.statSync(file).size > 1048576) throw Error();
    return hash(fs.readFileSync(file));
  });
  return hash(JSON.stringify([root,origin,hashes,advice]));
}

function binding(root) { return path.join(store(), hash(root)+'.codex'); }

function stateFor(root,id) {
  if (!valid(id)) throw Error();
  const cfg = read(binding(root));
  if (!(cfg.until > Date.now()) || cfg.pin !== pin(root)) throw Error('Refresh the review');
  const file = path.join(store(),hash(JSON.stringify([root,id,cfg.revision]))+'.checks');
  const state = fs.existsSync(file) ? read(file) : { checks:[] };
  return {file,state};
}

function transcriptPath(file,id) {
  if (!valid(id) || typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const relative = path.relative(sessions(), file).split(path.sep);
  return relative.length === 4 && /^\d{4}\/\d\d\/\d\d$/.test(relative.slice(0,3).join('/')) &&
    relative[3].startsWith('rollout-') && relative[3].endsWith('-'+id+'.jsonl') &&
    fs.realpathSync(file) === file && fs.statSync(file).isFile();
}

function native(data) {
  try {
    const id = data.session_id;
    if (!valid(id) || !data.cwd || data.isSidechain || data.agent_id || data.agent_type || data.parent_session_id ||
        data.is_subagent || data.isSubagent || data.parent_thread_id) return false;
    if (data.transcript_path) return transcriptPath(data.transcript_path,id);
    return process.env.CODEX_THREAD_ID === id || process.env.CODEX_SESSION_ID === id;
  } catch { return false; }
}

function classify(cmd) {
  if (typeof cmd !== 'string' || cmd.length > 2048 || /[;&|\n<>]/.test(cmd)) return '';
  const v = cmd.trim().replace(/^node\s+["']?/, '');
  if (v === cmd.trim()) return '';
  if (/^(?:~|\$HOME)\/\.experience\/src\/codex-decision\.js["']?\s+audit$/.test(v) ||
      v === path.join(os.homedir(), '.experience/src/codex-decision.js')+' audit') return 'delivery';
  return /^(?:\.\/)?tools\/exp-pretool-audit\.js["']?(?:\s|$)/.test(v) ? 'outcomes' : '';
}

function render(check, restore) {
  return '[EE · Codex ' + (restore ? 'handoff' : 'check') + '] ' + advice[check.kind] + ' [check ' + check.ticket + ']';
}

function guidance(data,tool,input) {
  try {
    if (!native(data) || !fs.existsSync(store())) return '';
    const event = data.hook_event_name;
    const restore = event === 'SessionStart' && ['compact','resume'].includes(data.source);
    const kind = event === 'PreToolUse' && tool === 'Bash' ? classify(input?.command) : '';
    const root = fs.realpathSync(data.cwd);
    if (fs.existsSync(path.join(store(),hash(root)+'.json'))) {
      const msg = require('./decision-experience').guidance(data,tool,input);
      if (msg) return msg;
    }
    if (!fs.existsSync(binding(root))) return '';
    if (!restore && !kind) {
      return event === 'PreToolUse' ? require('./correction-lessons').guide(root,data.session_id,tool,input) : '';
    }
    const { file,state } = stateFor(root,data.session_id);
    const now = Date.now();
    state.checks = state.checks.filter(c=>now>=c.at && now-c.at<DAY);
    let check;
    if (restore) {
      check = state.checks.filter(c=>!c.result).at(-1);
      if (!check || now - (check.restoreAt || 0)<300000) return '';
      check.restoreAt = now;
    } else {
      if (state.checks.some(c=>c.kind===kind && (!c.result || now-c.at<1800000))) return '';
      check = { kind,at:now,ticket:randomBytes(12).toString('hex') };
      state.checks.push(check);
      state.checks = state.checks.slice(-32);
    }
    write(file,state);
    return render(check,restore);
  } catch { return ''; }
}

// Resolve the current thread under the local sessions directory. Never accept
// a transcript path, row text, verdict or receipt supplied by a tool response.
function findTranscript(id) {
  const dirs = (base,pattern) => fs.readdirSync(base,{withFileTypes:true})
    .filter(d=>d.isDirectory() && pattern.test(d.name)).map(d=>path.join(base,d.name));
  const found = [];
  for (const y of dirs(sessions(),/^\d{4}$/)) for (const m of dirs(y,/^\d\d$/)) for (const d of dirs(m,/^\d\d$/)) {
    for (const n of fs.readdirSync(d)) if (n.endsWith('-'+id+'.jsonl')) found.push(path.join(d,n));
  }
  if (found.length!==1 || !transcriptPath(found[0],id)) throw Error('Cannot resolve session');
  return found[0];
}

async function receipts(file, checks) {
  const sent = new Set(), restored = new Set();
  for await (const line of readline.createInterface({input:fs.createReadStream(file),crlfDelay:Infinity})) {
    if (!line.includes('[check ') || !line.includes('developer')) continue;
    let entry;
    try { entry=JSON.parse(line); } catch { continue; }
    const p=entry.payload;
    if (entry.type!=='response_item' || p?.type!=='message' || p.role!=='developer' || !Array.isArray(p.content)) continue;
    const at=Date.parse(entry.timestamp);
    for (const block of p.content) {
      if (typeof block?.text!=='string') continue;
      for (const c of checks) {
        if (!(at>=c.at && at<=Date.now())) continue;
        if (block.text.includes(render(c,false))) sent.add(c.ticket);
        if (c.restoreAt && at>=c.restoreAt && block.text.includes(render(c,true))) restored.add(c.ticket);
      }
    }
  }
  return {sent,restored};
}

async function main() {
  const root=fs.realpathSync(process.cwd());
  const id=process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID;
  const [command,ticket]=process.argv.slice(2);
  if (command==='enable') {
    const file=binding(root);
    const digest=pin(root);
    if (!fs.existsSync(file) || read(file).pin!==digest || read(file).until<=Date.now()) {
      write(file,{pin:digest,revision:randomBytes(16).toString('hex'),until:Date.now()+30*DAY});
    }
    return {enabled:true,until:new Date(read(file).until)};
  }
  if (!['audit','applied','ignored'].includes(command)) throw Error();
  const {file,state}=stateFor(root,id);
  const {sent,restored}=await receipts(findTranscript(id),state.checks);
  if (command!=='audit') {
    const current=stateFor(root,id);
    const check=current.state.checks.find(c=>c.ticket===ticket);
    if (file!==current.file || !check || check.result || Date.now()-check.at>=DAY ||
        !(sent.has(ticket)||restored.has(ticket))) throw Error('A matching receipt is required');
    check.result=command;
    write(file,current.state);
    state.checks=current.state.checks;
  }
  return {attempts:state.checks.length, receipts:sent.size, restored:restored.size,
    applied:state.checks.filter(c=>c.result==='applied').length,
    ignored:state.checks.filter(c=>c.result==='ignored').length,
    pending:state.checks.filter(c=>!c.result && Date.now()-c.at<DAY).map(c=>c.ticket)};
}

function reviewed(root,id) {
  stateFor(root,id);
  return read(binding(root)).revision;
}
module.exports={native,guidance,receipts,reviewed,findTranscript,write};
if(require.main===module) main().then(result=>console.log(JSON.stringify(result))).catch(()=>{
  console.error('Use the reviewed EE checkout and current thread. Commands: enable, audit, applied <ticket>, ignored <ticket>.');
  process.exitCode=1;
});
