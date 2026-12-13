'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const src = path.resolve(__dirname,'../../.experience');
const { sourceRuntime } = require(path.join(src,'src/tool-outcome'));
const session = '01234567-1111-4222-8333-123456789abc';

test('Codex platform is independent of agent family and explicit runtime', () => {
  assert.equal(sourceRuntime(null,{}, {},'darwin'), 'codex-macos');
  assert.equal(sourceRuntime(null,{}, {},'linux'), 'codex-linux');
  assert.equal(sourceRuntime(null,{}, {},'win32'), 'codex-windows');
  assert.equal(sourceRuntime(null,{WSL_DISTRO_NAME:'Debian'}, {},'linux'), 'codex-wsl');
  assert.equal(sourceRuntime('antigravity',{}, {},'darwin'), 'antigravity');
  assert.equal(sourceRuntime(null,{CLAUDE_PROJECT_DIR:'/repo'}, {},'darwin'), 'claude-code');
});

function setup(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ee-codex-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const root = path.join(tmp,'project');
  const exp = path.join(tmp,'.experience');
  const cli = path.join(src,'src/codex-decision.js');
  const transcript = path.join(tmp,'.codex/sessions/2026/12/13/rollout-2026-12-13T12-00-00-'+session+'.jsonl');
  const env = {...process.env, HOME:tmp, USERPROFILE:tmp, CODEX_THREAD_ID:session, CODEX_SESSION_ID:session};
  for(const k of ['CLAUDE_PROJECT_DIR','CLAUDE_CODE_SESSION_ID','GEMINI_SESSION_ID','GEMINI_PROJECT_DIR']) delete env[k];
  for(const d of [path.dirname(transcript),root+'/docs',exp+'/src'])fs.mkdirSync(d,{recursive:true});
  fs.writeFileSync(transcript,'');
  for(const f of ['decision-experience.md','recall-quality.md'])fs.copyFileSync(path.join(src,'../docs',f),root+'/docs/'+f);
  fs.writeFileSync(exp+'/experience-core.js','exports.buildProjectBrief=()=>null;exports.interceptWithMeta=()=>{if(process.env.FAIL)throw Error();return {suggestions:process.env.HINT||"",surfacedIds:process.env.HINT?[{id:"a"}]:[]}}');
  fs.writeFileSync(exp+'/src/experiment.js','exports.holdoutArm=()=>({arm:process.env.ARM})');
  const run = (cmd,args,extra={})=>execFileSync(cmd,args,{cwd:root,env,encoding:'utf8',stdio:'pipe',...extra});
  run('git',['init','-q']);
  run('git',['remote','add','origin','https://github.com/muonroi/experience-engine.git']);
  const invoke=(...args)=>JSON.parse(run(process.execPath,[cli,...args]));
  const hook=(event,extra={},vars={})=>{
    const name=event==='SessionStart'?'interceptor-session.js':'interceptor.js';
    const data={session_id:session,cwd:root,turn_id:'t1',transcript_path:transcript,hook_event_name:event,
      tool_name:'Bash',tool_use_id:'call_test',tool_input:{command:'node ~/.experience/src/codex-decision.js audit'},...extra};
    return JSON.parse(run(process.execPath,[path.join(src,name)],{env:{...env,...vars},input:JSON.stringify(data)})||'{}');
  };
  const pre=(extra={},vars={})=>hook('PreToolUse',extra,vars);
  const append=(text,role='developer')=>fs.appendFileSync(transcript,JSON.stringify({timestamp:new Date().toISOString(),type:'response_item',payload:{type:'message',role,content:[{type:'input_text',text}]}})+'\n');
  return {root,exp,invoke,pre,hook,append,run,transcript};
}

test('Codex context, receipts, restoration and explicit outcome are distinct', t=>{
  const {invoke,pre,hook,append,exp}=setup(t);
  assert.deepEqual(pre(),{});
  invoke('enable');
  assert.deepEqual(pre({}, {ARM:'control'}),{});
  assert.deepEqual(pre({agent_id:'child'}),{});
  assert.deepEqual(pre({tool_input:{command:'echo node ~/.experience/src/codex-decision.js audit'}}),{});
  const msg=pre({}, {FAIL:'1'}).hookSpecificOutput;
  assert.equal(msg.hookEventName,'PreToolUse');
  assert.equal(msg.permissionDecision,undefined);
  assert.match(msg.additionalContext,/EE · Codex/);
  assert.deepEqual(pre(),{});
  append(msg.additionalContext,'assistant');
  append(msg.additionalContext,'user');
  assert.equal(invoke('audit').receipts,0);
  const ticket=msg.additionalContext.match(/\[check ([0-9a-f]{24})\]/)[1];
  assert.throws(()=>invoke('applied',ticket));
  append(msg.additionalContext);
  assert.equal(invoke('audit').receipts,1);
  const restored=hook('SessionStart',{source:'compact'}).hookSpecificOutput.additionalContext;
  assert.match(restored,/Codex handoff/);
  assert.equal(invoke('audit').restored,0);
  append(restored);
  assert.equal(invoke('audit').restored,1);
  assert.equal(invoke('applied',ticket).applied,1);
  assert.doesNotMatch(JSON.stringify(hook('SessionStart',{source:'resume'})),/Codex handoff/);
  const store=path.join(exp,'decision-cases');
  for(const f of fs.readdirSync(store))assert.doesNotMatch(fs.readFileSync(path.join(store,f),'utf8'),/call_test|\.jsonl|~\/|01234567-/);
});

test('Codex suggestions use model context, unchanged controls and no allow permission',t=>{
  const {pre}=setup(t);
  const msg=pre({}, {HINT:'Verified suggestion'});
  assert.deepEqual(msg,{hookSpecificOutput:{hookEventName:'PreToolUse',additionalContext:'Verified suggestion'}});
  assert.deepEqual(pre({}, {HINT:'should not surface',ARM:'control'}),{});
});

test('stale docs, changed origin, synthetic transcript path and unrelated session stay out',t=>{
  const {invoke,root,pre,hook,run}=setup(t);
  invoke('enable');
  assert.deepEqual(pre({transcript_path:'/tmp/other.jsonl'}),{});
  assert.match(JSON.stringify(pre()),/EE · Codex/);
  assert.doesNotMatch(JSON.stringify(hook('SessionStart',{source:'compact',session_id:'other'})),/Codex handoff/);
  run('git',['remote','set-url','origin','https://github.com/other/experience-engine']);
  assert.throws(()=>invoke('audit'));
  run('git',['remote','set-url','origin','https://github.com/muonroi/experience-engine.git']);
  fs.appendFileSync(root+'/docs/recall-quality.md','changed');
  assert.throws(()=>invoke('audit'));
});

test('outcome audit isolates the reviewed decision and does not treat the CLI exit as application',t=>{
  const {pre,invoke,hook,append}=setup(t);
  invoke('enable');
  const audit={tool_input:{command:'node tools/exp-pretool-audit.js ~/.experience/activity.jsonl'}};
  assert.deepEqual(pre({...audit,agent_type:'worker'}),{});
  const text=pre(audit).hookSpecificOutput.additionalContext;
  assert.match(text,/text-only.*unknown/);
  append(text);
  const summary=invoke('audit');
  assert.equal(summary.applied,0);
  assert.equal(summary.pending.length,1);
  assert.deepEqual(pre(audit),{});
  assert.doesNotMatch(JSON.stringify(hook('SessionStart',{source:'compact'},{ARM:'control'})),/handoff/);
  assert.equal(invoke('ignored',summary.pending[0]).ignored,1);
  assert.throws(()=>invoke('applied',summary.pending[0]));
  assert.doesNotMatch(JSON.stringify(hook('SessionStart',{source:'compact'})),/handoff/);
});

test('thin client installers include both the adapter and runtime classifier',()=>{
  const init=require('../../bin/init.js');
  const shell=fs.readFileSync(path.join(src,'setup-thin-client.sh'),'utf8').match(/THIN_SAFE_SRC=\(([^)]*)\)/)[1].trim().split(/\s+/);
  for (const file of ['codex-decision.js','tool-outcome.js','decision-experience.js','evidence-rules.js']) {
    assert.ok(init.THIN_SAFE_SRC.includes(file));
    assert.ok(shell.includes(file));
  }
});

test('escaped Unicode in rollout JSON retains the exact developer receipt',t=>{
  const {invoke,pre,append,transcript}=setup(t);
  invoke('enable');
  append(pre().hookSpecificOutput.additionalContext);
  fs.writeFileSync(transcript,fs.readFileSync(transcript,'utf8').replaceAll('·','\\u00b7').replaceAll('—','\\u2014'));
  assert.equal(invoke('audit').receipts,1);
});
