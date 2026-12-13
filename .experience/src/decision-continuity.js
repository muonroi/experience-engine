'use strict';

// The reviewed pilot may learn one narrow relation from current sources.
// Only fixed text, row numbers and a revision identifier can reach a prompt.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { inspect, local } = require('./decision-experience');
const { hash, read, save, source, rowsOf, store, RULES, LEDGER } = local;
const DAY = 86400000;
const COOLDOWN = 1800000;

function pin(root, binding) {
  const report = inspect(root, binding.task);
  if (!binding.keys.length || !binding.keys.every(key => report.cases.some(c => c.key === key)))
    throw Error('Reviewed evidence changed');
  return { slug: report.origin.split('/').pop(),
    digest: hash(JSON.stringify([root, report.origin, binding.task, binding.revision, hash(source(root, RULES))])) };
}

function enable(root, task, flags) {
  const file = path.join(store(),hash(root)+'.json');
  const binding = JSON.parse(read(file,8192));
  if (task===binding.task && flags.length===1 && flags[0]==='--off') {
    delete binding.continuity;
    save(file,binding);
    return;
  }
  if (flags.some(f => f !== '--agy-remote')) throw Error('Unexpected flag');
  if (binding.task !== task || !binding.observe || !(binding.until > Date.now())) throw Error('Review required');
  const {digest} = pin(root,binding);
  const lesson = derive(source(root,task+'/'+LEDGER));
  binding.continuity = { digest, remote: flags.includes('--agy-remote'), since:Date.now() };
  save(file,binding);
  console.log(JSON.stringify({enabled:true, remote:binding.continuity.remote,
    evidence:lesson ? [lesson.from,lesson.to,lesson.revision] : []}));
}

function derive(text) {
  const rows = rowsOf(text);
  const [a,b] = [...rows.values()].slice(-2);
  if (!a || !b || Number(a.id.slice(1)) >= Number(b.id.slice(1)) || a.date > b.date ||
      !text.trimEnd().startsWith('id\t') || hash(text.trimEnd().split(/\r?\n/).at(-1)) !== b.digest ||
      ![a,b].every(r => r.status === 'ACTIVE' && /^\d{4}-\d\d-\d\d$/.test(r.date) &&
        /^MEASURED\b/i.test(r.basis) && /\breverts?\b/i.test(r.condition))) return null;
  const revision = a.missing.match(/^solve rate on (r\d{1,5}[a-z]?)\b/i)?.[1].toLowerCase();
  if (!revision || !/\bcandidate test\b/i.test(a.claim) || !/^rate\b/i.test(b.missing) ||
      /\b(?:closed|resolved|already measured|no longer pending)\b/i.test(b.missing)) return null;
  const match = new RegExp('\\b'+revision+'\\b','i');
  if (!new RegExp('^'+revision+'\\b','i').test(a.claim) ||
      /\b(?:not|never|unmeasured|reported only|no-basis)\b/i.test(b.basis)) return null;
  if (![a.claim,a.basis,b.claim,b.basis].every(s => match.test(s)) ||
      !/\bfull\b/i.test(b.claim) || !/\bpass(?:ed)?\b/i.test(b.basis) ||
      !/\bfail(?:ed)?\b/i.test(b.basis) ||
      new Set(b.basis.toLowerCase().match(/\b[a-f0-9]{12,40}\b/g) || []).size < 2) return null;
  return { from:a.id,to:b.id,revision,key:hash(a.digest+b.digest) };
}

// The DB stays local. A boundary is a new native compact step, never just
// invocation zero. Query only while a reviewed decision is outstanding.
function compactIndex(id) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return null;
  try {
    const db = path.join(os.homedir(),'.gemini/antigravity-cli/conversations',id+'.db');
    const stat = fs.lstatSync(db);
    if (!stat.isFile() || stat.uid !== process.getuid()) return null;
    const script = [
      'import sqlite3,sys,pathlib',
      'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve(strict=True).as_uri()+"?mode=ro",uri=True,timeout=0.04)',
      'db.execute("pragma query_only=on")',
      'print(db.execute("select coalesce(max(idx),-1) from steps where step_type=23").fetchone()[0])',
    ].join('\n');
    const value = Number(execFileSync('python3',['-I','-c',script,db],
      {timeout:220,encoding:'utf8',stdio:['ignore','pipe','ignore'],maxBuffer:64}).trim());
    return Number.isSafeInteger(value) ? value : null;
  } catch { return null; }
}

function advanced(dir, ticket, id) {
  const idx=compactIndex(id);
  if (idx===null) return false;
  const file=path.join(dir,ticket+'.boundary');
  const previous=fs.existsSync(file) ? JSON.parse(read(file,128)).index : null;
  if (idx!==previous) save(file,{index:idx});
  return Number.isInteger(previous) && idx>previous;
}

function activity(root, task, cwd, tool, input) {
  const channel = path.join(root,'.planning/agent-channel/CHANNEL.md');
  const folder = path.join(root,task);
  let message = '';
  let scoped = false;
  if (tool === 'Bash') {
    const cmd = input?.command;
    if (typeof cmd !== 'string' || cmd.length > 65536) return null;
    message = require('./evidence-rules').channelText(channel,cwd,cmd);
    if (message && fs.existsSync(channel) && fs.realpathSync(channel)!==channel) return null;
    const append = cmd.match(/^\s*printf\s+'([^'\n]{1,8192})'\s*>>\s*([\w./-]+)\s*$/);
    if (!message && append && path.resolve(cwd,append[2])===path.join(folder,LEDGER)) {
      message=append[1].replace(/\\t/g,' ');
      scoped=true;
    }
    if (!message && !/^\s*(?:echo|printf)\b|\b(?:ssh|scp|pushd|popd)\b|\.\.\/|<<|>>/.test(cmd)) {
      const files = [...cmd.matchAll(/(?:^|[\s"'=])([\w./-]+)/g)].map(m => m[1]);
      scoped = files.some(f => {
        const p = path.resolve(cwd,f);
        return p===folder || p.startsWith(folder+'/');
      });
      if (scoped) message=cmd;
    }
  } else if (['Write','Edit'].includes(tool) && typeof input?.file_path === 'string') {
    const file = path.resolve(cwd,input.file_path);
    if (fs.existsSync(file) && fs.realpathSync(file)!==file) return null;
    scoped = file.startsWith(folder+'/');
    if (scoped || file===channel) message = tool==='Write' ? input.content : input.new_string;
  }
  if (!message || typeof message!=='string' || message.length>65536) return null;
  const namedTasks = message.match(/(?<![\w.-])challenges\/[\w-]+/g) || [];
  if (namedTasks.some(name => name !== task)) return null;
  const topic = /\b(?:solver|solve rate|candidate|release|submit|adopt|revert)\b/i.test(message) ? 'selection'
    : /\b(?:test\.sh|offline|container|base suite|coverage|isolated run)\b/i.test(message) ? 'measurement' : '';
  if (!topic) return null;
  return { message, scoped, topic, ledger:tool==='Bash' && scoped && input.command.includes('>>') };
}

function guide({root,binding,data,tool,input,delivery}) {
  const agy = delivery==='defer' || delivery==='consume' || data.session_id.startsWith('agy:');
  const consuming = delivery==='consume';
  const resume = data.hook_event_name==='SessionStart' && ['compact','resume'].includes(data.source);
  const action = !resume && data.hook_event_name==='PreToolUse' &&
    activity(root,binding.task,data.cwd,tool,input);
  if (!resume && !action) return '';
  const ticket = hash(JSON.stringify([root,binding.revision,data.session_id,'continuity',binding.continuity.since])).slice(0,24);
  const file = path.join(store(),ticket+'.continuity');
  const state = fs.existsSync(file) ? JSON.parse(read(file,4096)) : {scope:hash(root)};
  if (state.scope!==hash(root)) return '';
  const now = Date.now();
  const fresh = state.key && now >= state.at && now-state.at < DAY;
  let compact = false;
  if (consuming && fresh && !state.queued) {
    const idx = compactIndex(data.session_id.slice(4));
    if (idx!==null && idx!==state.index) {
      compact = Number.isInteger(state.index) && idx>state.index;
      state.index=idx;
      save(file,state);
    }
  }
  if (resume && !state.remote && (!fresh || consuming && !state.queued && !compact)) return '';
  const verified=pin(root,binding);
  if (verified.digest!==binding.continuity.digest) return '';
  const lesson=derive(source(root,binding.task+'/'+LEDGER));
  const current=lesson && lesson.key===state.key && fresh;
  const relevant=action && lesson && new RegExp('\\b'+lesson.revision+'\\b','i').test(action.message);
  const deciding=relevant && action.topic==='selection' &&
    /\b(?:adopt|select|choose|decision|release|submit|solve rate|revert)\b/i.test(action.message) &&
    !/\b(?:do not|not verified|no-basis|unmeasured|not ready|hold|defer)\b/i.test(action.message) &&
    (!action.scoped || tool!=='Bash' || action.ledger);
  if (action && deciding && state.dismissed!==lesson.key && (!current || state.observed || now-state.at>=COOLDOWN)) {
    Object.assign(state,{key:lesson.key,at:now,queued:agy,observed:false,restored:0,index:agy?compactIndex(data.session_id.slice(4)):null});
    delete state.remote;
    save(file,state);
    if (agy) return '';
  } else if (resume && current && (state.queued || compact || !consuming && (!state.restored || now-state.restored>=300000))) {
    state.queued=false;
    state.observed=false;
    state.restored=now;
    delete state.remote;
    save(file,state);
  } else {
    // Preserve an observed comparison without requiring an earlier warning.
    // Never infer that a tool passed or failed from command text.
    if (relevant && action.scoped && action.topic==='selection' && !current &&
        state.dismissed!==lesson.key && /\b(?:patch|solver|solve rate)\b/i.test(action.message)) {
      Object.assign(state,{key:lesson.key,at:now,queued:false,observed:true,restored:0,
        index:agy?compactIndex(data.session_id.slice(4)):null});
      save(file,state);
    }
    if (agy && binding.continuity.remote) {
      if (action && (action.scoped || relevant) && !state.queued && (!state.lastQuery || now-state.lastQuery>=COOLDOWN)) {
        state.remote={topic:action.topic,at:now};
        save(file,state);
      } else if (consuming && state.remote) {
        const queued=state.remote;
        delete state.remote;
        save(file,state);
        if (now>=queued.at && now-queued.at<120000) {
          state.lastQuery=now;
          save(file,state);
          return retrieve({root,task:binding.task,session:data.session_id,slug:verified.slug,topic:queued.topic,started:data.started});
        }
      }
    }
    return '';
  }
  const title = resume && (!consuming || compact) ? 'decision handoff' : 'before this decision';
  return '[EE · '+title+'] ['+lesson.from+' → '+lesson.to+'] '+lesson.revision+
    ' has mixed full-check results. The ledger still lists a rate gap. Check '+binding.task+'/'+LEDGER+
    ' columns 4–7 and later runs before carrying results to another patch. Confirm the exact revision, solve rate and rollback condition. [check '+ticket+']';
}

const topics = {
  selection: 'Before selecting a candidate patch verify solver runs, solve rate, exact revision and rollback conditions',
  measurement: 'Check isolated container test.sh base and new evidence with input hashes before claiming behavior',
};

// Only a bounded topic and the reviewed ledger path go over the existing
// authenticated passive route. Never enqueue failed requests for later replay.
async function retrieve({root,task,session,slug,topic,started=Date.now()},client=require('../remote-client')) {
  try {
    const config=client.loadConfig();
    if (!Object.hasOwn(topics,topic) || !client.isRemoteEnabled(config) ||
        !/^agy:[a-f0-9-]{36}$/i.test(session) ||
        !Array.isArray(config.projectCheckouts) ||
        !config.projectCheckouts.some(p=>p?.root===root && p.slug===slug)) return '';
    const remaining=2450-Math.max(0,Date.now()-started);
    const timeoutMs=Math.min(2050,client.getHookTimeoutMs(config),remaining);
    if (!(timeoutMs>=250)) return '';
    const result=await client.requestJson('POST','/api/intercept',{
      toolName:'UserPrompt', sourceKind:'agy-hook', sourceRuntime:'antigravity',
      sourceSession:session, cwd:root, project_slug:slug, skipRoute:true,
      hookEvent:'PreInvocation', runtime:'antigravity',
      toolInput:{_promptHook:true,command:topics[topic],file_path:path.join(root,task,LEDGER)},
    },{config,timeoutMs});
    if (result?.experiment) client.rememberExperimentArm(session,result.experiment);
    if (result?.experiment?.arm==='control' || !Array.isArray(result?.surfacedIds) ||
        typeof result.suggestions!=='string') return '';
    for (const item of result.surfacedIds) {
      const tags=[item?.projectSlug,item?.scope?.project_slug,item?.scope?.projectSlug].filter(t=>t!=null);
      if (!tags.length || tags.some(t=>t!==slug) || item.superseded ||
          !/^experience-(behavioral|selfqa)$/.test(item.collection) ||
          !/^[0-9a-f-]{8,64}$/i.test(item.id) || typeof item.solution!=='string') continue;
      const id=item.id.slice(0,8);
      const label='[id:'+id+' col:'+item.collection+']';
      const line=item.solution.trim();
      const relevant=topic==='selection' ? /\b(?:solver|solve rate|candidate patch|rollback)\b/i
        : /\b(?:container|test\.sh|isolated run|offline)\b/i;
      if (line.length<=560 && !/[\x00-\x1f]|\[id:|\[EE ·/i.test(line) && relevant.test(line) &&
          result.suggestions.includes(label) && result.suggestions.includes(line)) {
        return '[EE · project experience] '+line+' '+label;
      }
    }
  } catch { /* An unavailable brain never blocks the next model turn. */ }
  return '';
}

module.exports = { derive, enable, guide, compactIndex, advanced, activity, retrieve };
