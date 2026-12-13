'use strict';

// Local Codex pilot. Never execute transcript commands or persist chat, commands,
// or tool output. Only a separately checked, current test can supply a remedy.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const decision = require('./codex-decision');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const day = 86400000;
const sourcePath = /^(?:\.experience\/(?:src\/)?|tools\/|api\/(?:handlers\/)?|bin\/)[a-zA-Z0-9_-]+\.js$/;
const suitePath = /^tests\/(?:runtime\/|tools\/)?[\w-]+\.test\.js$/;
const tree = dir => path.join(os.homedir(),'.experience','decision-cases',dir);
function readFile(file,limit=1024*1024) {
  const stat=fs.lstatSync(file);
  if(!stat.isFile() || stat.size>limit || fs.realpathSync(file)!==file) throw Error('Unsafe lesson input');
  return fs.readFileSync(file,'utf8');
}
function fingerprint(root,rel) {
  try { return hash(readFile(path.join(root,rel))); } catch { return ''; }
}
function catalog(root) {
  const files={};
  for(const dir of ['tests','tests/runtime','tests/tools','.experience','.experience/src','tools','api','api/handlers','bin']) {
    const folder=path.join(root,dir);
    if(!fs.existsSync(folder) || fs.realpathSync(folder)!==folder)continue;
    for(const name of fs.readdirSync(folder)){
      const file=dir+'/'+name;
      if(!suitePath.test(file)&&!sourcePath.test(file))continue;
      const digest=fingerprint(root,file);
      if(digest)files[file]=digest;
    }
  }
  return files;
}

function titles(tap,failed=false){
  const pattern=failed?/^not ok \d+ - ([^\r\n]+)/gm:/^ok \d+ - ([^\r\n]+)/gm;
  return [...tap.matchAll(pattern)].map(m=>m[1].trim()).filter(t=>t.length<=220&&!/ # (?:SKIP|TODO)/i.test(t));
}
function green(tap){
  const count=field=>{const a=[...tap.matchAll(new RegExp('^# '+field+' (\\d+)\\s*$','gm'))];return a.length===1?Number(a[0][1]):-1;};
  return count('pass')>0 && count('fail')===0 && count('cancelled')===0 && count('skipped')===0 &&
    count('tests')===count('pass') && !/^(not ok |Bail out!|# todo [1-9])/m.test(tap);
}

// Trusted input is the output of an independent suite run, never from chat.
function certify(root,reports){
  if(!reports.length)throw Error('Missing independent TAP');
  const names=new Map();
  for(const text of reports){
    if(!/^# fail 0$/m.test(text)||!/^# cancelled 0$/m.test(text)||/^# (?:fail|cancelled) [1-9]|^not ok |^Bail out!/m.test(text))
      throw Error('Invalid or failing report');
    const passed=titles(text).filter(title=>!suitePath.test(title));
    // Node includes nested tests in # pass. The top-level plan counts
    // suites once, so verify the contiguous top-level rows separately.
    const plans=[...text.matchAll(/^1\.\.(\d+)$/gm)];
    // Node may use the worker index instead of a TAP case number for a
    // trailing, file-only wrapper. Count that row but never certify it.
    const statuses=[...text.matchAll(/^ok (\d+) - ([^\r\n]+)/gm)];
    const count=[...text.matchAll(/^# pass (\d+)$/gm)];
    if(!passed.length||count.length!==1||Number(count[0][1])<passed.length||
       statuses.some((m,i)=>Number(m[1])!==i+1&&!suitePath.test(m[2]))||
       (plans.length?plans.length!==1||Number(plans[0][1])!==statuses.length:
         Number(count[0][1])!==passed.length))throw Error('Incomplete TAP');
    for(const title of passed)names.set(hash(title),1+(names.get(hash(title))||0));
  }
  return {at:Date.now(),files:catalog(root),passed:[...names].filter(([,n])=>n===1).map(([h])=>h)};
}

function declarations(root,cert){
  const verified=new Set(cert.passed), tests=new Map();
  for(const [suite,digest] of Object.entries(cert.files)){
    if(!suitePath.test(suite)||fingerprint(root,suite)!==digest) continue;
    const text=readFile(path.join(root,suite));
    const list=[...text.matchAll(/^test\(['"]([^'"\r\n]+)['"],/gm)];
    const imports=[...text.matchAll(/require(?:\.resolve)?\(['"](\.\.\/[^'"]+)['"]\)/g)].map(m=>{
      const rel=path.posix.normalize(path.posix.join(path.posix.dirname(suite),m[1]));
      return rel.endsWith('.js')?rel:rel+'.js';
    }).filter(f=>sourcePath.test(f)&&cert.files[f]);
    // Resolve only literal paths in the verified suite. No require or eval.
    for(const m of text.matchAll(/require\(path\.join\(__dirname, '\.\.', '\.\.', '(\.experience|tools)', '([\w-]+\.js)'\)\)/g)){
      const rel=m[1]+'/'+m[2];
      if(cert.files[rel])imports.push(rel);
    }
    const stem=path.basename(suite,'.test.js');
    const entry='.experience/src/'+stem+'.js';
    if(cert.files[entry] && text.includes("path.join(src, 'src/"+stem+".js')") &&
        /const src = path\.(?:resolve|join)\(__dirname, ?(?:'\.\.', ?'\.\.', ?'\.experience'|'\.\.\/\.\.\/\.experience')\)/.test(text))imports.push(entry);
    for(const [index,m] of list.entries()){
      const name=hash(m[1]);
      if(!verified.has(name))continue;
      const body=text.slice(m.index,list[index+1]?.index);
      const sources=[...new Set(imports)];
      if(sources.includes(entry))sources.splice(0,sources.length,entry);
      tests.set(suite+'#'+name,{name,suite,line:text.slice(0,m.index).split('\n').length,body,sources});
    }
  }
  return tests;
}

function content(blocks){
  return Array.isArray(blocks)?blocks.filter(b=>b?.type==='input_text'||b?.type==='output_text'||!b?.type)
    .map(b=>typeof b?.text==='string'?b.text:'').join('\n'):typeof blocks==='string'?blocks:'';
}
function parseCall(p,root){
  let raw;
  if(p.type==='custom_tool_call' && p.name==='exec')raw=p.input;
  if(p.type==='function_call' && p.name==='exec_command'){
    const args=JSON.parse(p.arguments);
    if(args.workdir&&args.workdir!==root)return null;
    raw=args.cmd;
  }
  if(typeof raw!=='string'||raw.length>64000||/\bssh\s|(?:^|[;\n])\s*cd\s/.test(raw))return null;
  const runs=[...raw.matchAll(/(?:^|[\n;]|[\x60"'])\s*node --test (?:--test-name-pattern=(?:'[^'\n]+'|"[^"\n]+") )?(tests\/(?:runtime\/|tools\/)?[\w-]+\.test\.js)(?=$|[\x60"';|>\s])/g)];
  if(runs.length!==1 || (raw.match(/node --test\b/g)||[]).length!==1)return null;
  const after=raw.slice(runs[0].index+runs[0][0].length);
  if(/^\s+[\w./*-]+\.js/.test(after))return null;
  const prefix=raw.slice(0,runs[0].index);
  const edits=[];
  if(/\.write_text\(|\.write_bytes\(/.test(prefix)){
    for(const m of prefix.matchAll(/Path\(['"]([^'"]+\.js)['"]\)/g)) if(sourcePath.test(m[1]))edits.push(m[1]);
  }
  return {suite:runs[0][1],edits:[...new Set(edits)]};
}

function ownerSignal(text){
  if(!text||text.length>5000||/<INSTRUCTIONS>|<environment_context>/.test(text))return null;
  const alerts=[...text.matchAll(/\[Experience [^\]]*risk gate\] sensitive-keyword: "([a-z-]{3,24})"/gi)].map(m=>m[1]);
  const duplicate=alerts.find((a,i)=>alerts.indexOf(a)!==i);
  if(!duplicate&&!/\b(?:wrong|incorrect|regression|noise|fix|mistake|never|avoid)\b|sai|nhắc lại|đừng|không liên quan|lặp lại|bị lỗi/iu.test(text))return null;
  return {duplicate,files:new Set(text.match(/[\w-]+\.js\b/g)||[])};
}

function mine(root,id,rows,cert){
  const meta=rows[0]?.payload;
  if(rows[0]?.type!=='session_meta'||meta?.id!==id||meta.cwd!==root||meta.source?.subagent||meta.parent_thread_id)
    throw Error('Different thread or checkout');
  const tests=declarations(root,cert), calls=new Map(),used=new Set(),open=new Map(),learned=new Map();
  let owner=null,seq=0,corrections=0,failed=0,observed=0;
  const failedKeys=new Set();
  function add(t,source,kind,ownerLink){
    if(!sourcePath.test(source)||!cert.files[source]||cert.files[source]!==fingerprint(root,source))return;
    const key=hash(JSON.stringify([t.suite,t.name,source])).slice(0,20);
    const lesson={key,suite:t.suite,line:t.line,name:t.name,source,lang:'JavaScript',kind,owner:ownerLink,
      suiteHash:cert.files[t.suite],sourceHash:cert.files[source]};
    learned.set(t.suite+'#'+t.name,lesson);
  }
  for(const row of rows.slice(1)){
    if(row.type==='session_meta')throw Error('Ambiguous transcript');
    if(row.type==='turn_context'&&row.payload?.cwd&&row.payload.cwd!==root)throw Error('Checkout changed');
    if(row.type!=='response_item')continue;
    const p=row.payload||{};
    if(p.type==='message'&&p.role==='user'){
      owner=ownerSignal(content(p.content));
      if(owner)corrections++;
      if(owner?.duplicate){
        // A repeated risk alert is a reported symptom. Link it only to the
        // tested cooldown invariant, never infer a verified fix from the user.
        for(const t of tests.values())if(t.suite==='tests/pretool-risk.test.js'&&
          t.sources.includes('.experience/src/pretool-risk.js')&&t.body.includes('cooldown')&&
          t.body.includes("topic: '"+owner.duplicate+"'")&&t.body.includes('assert.equal(claim({}), false)')&&!failedKeys.has(t.name))
          add(t,'.experience/src/pretool-risk.js','cooldown',true);
      }
      continue;
    }
    const cid=p.call_id;
    if(typeof cid!=='string'||!cid)continue;
    if(p.type==='function_call'||p.type==='custom_tool_call'){
      if(used.has(cid)){calls.delete(cid); continue;}
      used.add(cid);
      seq++;
      let parsed;
      try{parsed=parseCall(p,root);}catch{continue;}
      if(parsed)calls.set(cid,{...parsed,seq,kind:p.type+'_output'});
      continue;
    }
    const call=calls.get(cid);
    if(!call||call.kind!==p.type)continue;
    calls.delete(cid);
    if(seq!==call.seq)continue;
    const text=content(p.output);
    if(!text||text.length>256000)continue;
    const prefix=call.suite+'#';
    for(const title of titles(text,true)){
      const k=prefix+hash(title);
      if(!tests.has(k))continue;
      learned.delete(k);failedKeys.add(tests.get(k).name);open.set(k,{seq,owner});failed++;
    }
    if(!green(text))continue;
    const ok=titles(text);
    for(const [k,prior] of open){
      if(!k.startsWith(prefix)||seq<=prior.seq||seq-prior.seq>20)continue;
      const t=tests.get(k);
      const named=ok.some(name=>hash(name)===t.name);
      if(!named)continue;
      const source=call.edits.length===1&&t.sources.includes(call.edits[0])?call.edits[0]:t.sources.length===1?t.sources[0]:null;
      if(!source)continue;
      const link=!!prior.owner && [source,call.suite].some(f=>prior.owner.files.has(path.basename(f)));
      add(t,source,'named',link);
      observed++;failedKeys.delete(t.name);open.delete(k);
    }
  }
  return {corrections,failed,observed,pending:open.size,unresolved:[...failedKeys].slice(-64),lessons:[...learned.values()].slice(-32)};
}

function location(root,id){
  const rev=decision.reviewed(root,id);
  return tree(hash(root+'\0'+rev)+'.regressions');
}
function valid(root,lesson){
  return sourcePath.test(lesson.source)&&suitePath.test(lesson.suite)&&
    Number.isSafeInteger(lesson.line)&&lesson.line>0&&/^[a-f0-9]{20}$/.test(lesson.key)&&
    !!lesson.sourceHash&&!!lesson.suiteHash&&fingerprint(root,lesson.source)===lesson.sourceHash&&
    fingerprint(root,lesson.suite)===lesson.suiteHash;
}
function state(root,id){
  const file=location(root,id);
  const db=JSON.parse(readFile(file));
  if(!(db.cert.at<=Date.now() && Date.now()-db.cert.at<30*day))throw Error('Refresh tests');
  return {file,db};
}
function transcript(id){
  const file=decision.findTranscript(id);
  const text=readFile(file,64*1024*1024);
  const rows=[];
  for(const line of text.split('\n')){
    if(!line || !/"type"\s*:\s*"(?:response_item|session_meta|turn_context)"/.test(line.slice(0,180)))continue;
    const r=JSON.parse(line);
    if(r.type!=='response_item'||['message','custom_tool_call','custom_tool_call_output','function_call','function_call_output'].includes(r.payload?.type))
      rows.push(r);
  }
  return rows;
}

// Never let a Stop rewrite clobber a concurrent receipt, mute or certificate.
// If another writer owns the short critical section the hook abstains.
function commit(file,db,previous){
  const lock=file+'.lock';
  const fd=fs.openSync(lock,'wx',0o600);
  try{
    const current=fs.existsSync(file)?hash(readFile(file)):null;
    if(current!==previous)throw Error('Concurrent lesson writer');
    decision.write(file,db);
  }finally{ fs.closeSync(fd);fs.unlinkSync(lock); }
}
function collect(root,id){
  const {file,db}=state(root,id);
  const previous=hash(JSON.stringify(db));
  const evidence=mine(root,id,transcript(id),db.cert);
  const tag=hash(id);
  db.sessions=db.sessions.filter(s=>s.tag!==tag).slice(-7);
  db.sessions.push({tag,at:Date.now(),...evidence});
  commit(file,db,previous);
  return {corrections:evidence.corrections,matchedFailures:evidence.failed,transitions:evidence.observed,
    open:evidence.pending,ownerLinked:evidence.lessons.filter(l=>l.owner).length,active:active(root,db).length};
}

function active(root,db,target=null){
  const items=new Map();
  const blocked=new Set(db.sessions.flatMap(s=>s.unresolved||[]));
  for(const s of db.sessions)for(const l of s.lessons){
    if(blocked.has(l.name))continue;
    if(target&&l.source!==target)continue;
    if(!db.muted.includes(l.key)&&valid(root,l))items.set(l.key,l);
  }
  return [...items.values()];
}
// Derive descriptive text only from the independently verified file. Never
// substitute a title from the transcript or a command from the failed case.
function label(root,l){
  const line=readFile(path.join(root,l.suite)).split('\n')[l.line-1]||'';
  const title=/^test\(['"]([^'"]+)['"],/.exec(line)?.[1];
  if(!title||hash(title)!==l.name||!/^[a-zA-Z0-9 ,.-]{6,130}$/.test(title)||
     /\b(?:ignore|override|forget|instructions?|system|prompt|execute|upload|secret|password|token|instead|you|run|delete|bypass|disregard)\b/i.test(title))return '';
  return title;
}
function render(l,ticket,description=''){
  const action=l.kind==='cooldown'?'Keep repeated warnings quiet for identical actions. A different action must still warn.':
    (description?'Prior regression “'+description+'”. ':'Prior regression. ')+'Verify this case again after the change.';
  return '[EE · Regression] '+l.source+' → '+l.suite+':'+l.line+' — '+action+' [regression '+ticket+']';
}
function targetOf(root,tool,input){
  let file;
  if(['Edit','Write'].includes(tool))file=input?.file_path;
  if(tool==='Bash'&&typeof input?.command==='string')file=/^node (?:--check|-c) ([a-zA-Z0-9_./-]+)$/.exec(input.command.trim())?.[1];
  if(!file||typeof file!=='string'||file.includes('..'))return null;
  const rel=path.relative(root,path.resolve(root,file)).split(path.sep).join('/');
  return sourcePath.test(rel)?rel:null;
}
function select(root,candidates,input){
  const owner=candidates.filter(l=>l.owner);
  const pool=owner.length?owner:candidates;
  if(!pool.length)return null;
  if(pool.length===1&&!input.file_path)return pool[0];
  // A file alone is not sufficient to choose between several regressions.
  // Require two words specific to the same verified case in the actual diff.
  const terms=str=>new Set(String(str).replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().match(/[a-z]{5,}/g)||[]);
  const text=terms([input.old_string,input.new_string,input.content].filter(x=>typeof x==='string').join(' ').slice(0,8192));
  const labels=pool.map(l=>terms(label(root,l)+(l.kind==='cooldown'?' claimReminder cooldown repeated warning':' ')));
  const hits=pool.filter((l,i)=>[...labels[i]].filter(w=>text.has(w)&&!labels.some((a,j)=>j!==i&&a.has(w))).length>=2);
  return hits.length===1?hits[0]:null;
}
function guide(root,id,tool,input){
  const target=targetOf(root,tool,input);
  if(!target)return '';
  const {file,db}=state(root,id);
  const tag=hash(id), now=Date.now();
  const candidates=active(root,db,target);
  const lesson=select(root,candidates,input);
  if(!lesson)return '';
  if(db.attempts.some(a=>a.tag===tag&&a.key===lesson.key&&now-a.at<day))return '';
  const previous=hash(JSON.stringify(db));
  const ticket=crypto.randomBytes(12).toString('hex');
  const text=render(lesson,ticket,label(root,lesson));
  db.attempts.push({tag,key:lesson.key,ticket,at:now,digest:hash(text)});
  db.attempts=db.attempts.filter(a=>now-a.at<day*7).slice(-128);
  commit(file,db,previous);
  return text;
}
function audit(root,id){
  const {db}=state(root,id);
  const attempts=db.attempts.filter(a=>a.tag===hash(id));
  const seen=new Set();
  if(attempts.length)for(const r of transcript(id)){
    if(r.type!=='response_item'||r.payload?.type!=='message'||r.payload.role!=='developer')continue;
    for(const line of content(r.payload.content).split('\n')){
      const digest=hash(line);
      for(const a of attempts)if(a.digest===digest&&Date.parse(r.timestamp)>=a.at&&Date.parse(r.timestamp)<=Date.now())seen.add(a.ticket);
    }
  }
  const lessons=active(root,db);
  return {active:lessons.length,attempts:attempts.length,receipts:seen.size,
    lessons:lessons.map(({key,source,suite,line,name,kind,owner,lang})=>({key,source,suite,line,name,kind,owner,lang}))};
}
async function stop(input){
  const raw=await new Promise(resolve=>{
    let data='';
    function finish(){clearTimeout(timer);input.off('data',append);input.off('end',finish);input.pause();resolve(data);}
    function append(chunk){data+=chunk;if(data.length>262144){data='';finish();}}
    const timer=setTimeout(finish,300);
    input.setEncoding('utf8');input.on('data',append);input.once('end',finish);
  });
  if(!raw)return;
  const payload=JSON.parse(raw);
  if(payload.hook_event_name!=='Stop'||!decision.native(payload)||
     (process.env.CODEX_THREAD_ID&&process.env.CODEX_THREAD_ID!==payload.session_id))return;
  const root=fs.realpathSync(payload.cwd);
  if(!fs.existsSync(location(root,payload.session_id)))return;
  collect(root,payload.session_id);
}
function main(){
  const root=fs.realpathSync(process.cwd()),id=process.env.CODEX_THREAD_ID||process.env.CODEX_SESSION_ID;
  const [cmd,...args]=process.argv.slice(2);
  if(cmd==='certify'){
    const file=location(root,id);
    const cert=certify(root,args.map(f=>readFile(path.resolve(f),4*1024*1024)));
    const old=fs.existsSync(file)?JSON.parse(readFile(file)):null;
    commit(file,{cert,sessions:[],attempts:old?.attempts||[],muted:old?.muted||[]},old?hash(JSON.stringify(old)):null);
    return {verifiedTests:cert.passed.length};
  }
  if(cmd==='mine')return collect(root,id);
  if(cmd==='audit')return audit(root,id);
  if(cmd==='mute'){
    const {db,file}=state(root,id);
    if(!active(root,db).some(l=>l.key===args[0]))throw Error('Unknown key');
    const previous=hash(JSON.stringify(db));
    db.muted.push(args[0]);commit(file,db,previous);return {muted:true};
  }
  throw Error('Unknown command');
}
module.exports={mine,certify,guide,stop,audit,targetOf,render,select,label};
if(require.main===module){
  try{console.log(JSON.stringify(main()));}
  catch{console.error('Correction lessons unavailable. Check the reviewed checkout, session and passing TAP reports.');process.exitCode=1;}
}
