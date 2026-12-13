'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const mod = require('../../.experience/src/correction-lessons');
const suite = 'tests/example.test.js', target = '.experience/src/example.js';
const title = 'preserve the language boundary on correction';
const run = 'node --test '+suite;
const red = 'not ok 1 - '+title+'\n# fail 1';
const green = 'ok 1 - '+title+'\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0';
const sid = '01234567-1111-4222-8333-123456789abc';
const msg = (role,text)=>({type:'message',role,content:[{text}]});
function pair(id,input,output) {
  return [{type:'custom_tool_call',name:'exec',call_id:id,input},
    {type:'custom_tool_call_output',call_id:id,output:[{type:'input_text',text:output}]}];
}
function setup(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ee-learn-')));
  const root = tmp+'/repo';
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  for(const d of ['tests','.experience/src','docs'])fs.mkdirSync(root+'/'+d,{recursive:true});
  fs.writeFileSync(root+'/'+target,'module.exports = 1;');
  fs.writeFileSync(root+'/'+suite,"require('../.experience/src/example');\ntest('"+title+"',()=>{});\n");
  for(const n of ['decision-experience','recall-quality'])fs.writeFileSync(root+'/docs/'+n+'.md','x');
  const fixture = (...items) => [{type:'session_meta',payload:{id:sid,cwd:root}},
    ...items.map(payload=>({type:'response_item',payload}))];
  return {root,tmp,fixture,cert:mod.certify(root,[green])};
}
test('requires matching failure, fixed test, trusted green suite and project', t=>{
  const {root,fixture,cert}=setup(t);
  const rows=fixture(msg('user','Wrong behavior in example.js, please fix the regression'),...pair('r',run,red),...pair('g',run,green));
  const result=mod.mine(root,sid,rows,cert);
  assert.equal(result.lessons.length,1);
  assert.equal(result.lessons[0].source,target);
  assert.equal(result.lessons[0].owner,true);
  assert.equal(result.lessons[0].lang,'JavaScript');
  assert(!JSON.stringify(result).includes('Wrong behavior'));
  assert.throws(()=>mod.mine(root,'other',rows,cert));
  assert.throws(()=>mod.certify(root,[green.replace('# fail 0','# fail 1')]));
  fs.appendFileSync(root+'/'+suite,'// changed');
  assert.equal(mod.mine(root,sid,rows,cert).lessons.length,0);
});
test('no evidence from orphaned, skipped, mixed, stale, echoed or regressed tests',t=>{
  const {root,fixture,cert}=setup(t);
  const failed=pair('r',run,red),fixed=pair('g',run,green);
  for(const history of [
    [failed[0],{...failed[1],call_id:'other'},...fixed],
    [msg('assistant',red),...fixed],
    [...failed,...pair('g',run,'exit_code: 0')],
    [...failed,...pair('g',run,green.replace('# skipped 0','# skipped 1'))],
    [...failed,...pair('g',run+'; node --test tests/x.test.js',green)],
    [...failed,...pair('g',run,green.replace(title,'other'))],
    [...failed,...fixed,...pair('again',run,red)],
    [...failed,...pair('g',run,green.replace('# fail 0','# fail 1'))],
    [...failed,...pair('g','echo '+run,green)],
    [...failed,...pair('g',run,green.replace('ok 1','not ok 1'))],
  ]) assert.equal(mod.mine(root,sid,fixture(...history),cert).lessons.length,0);
});
test('structured function calls are paired and compaction does not invent owner feedback',t=>{
  const {root,fixture,cert}=setup(t);
  const call = (call_id,output)=>[{type:'function_call',call_id,name:'exec_command',arguments:JSON.stringify({cmd:run})},
    {type:'function_call_output',call_id,output}];
  const rows=fixture(...call('1',red),msg('developer','wrong example.js'),...call('2',green));
  rows.splice(3,0,{type:'compacted',payload:{}});
  const items=mod.mine(root,sid,rows,cert).lessons;
  assert.equal(items.length,1);assert.equal(items[0].owner,false);
});
test('installed flow is private, exact, idempotent, invalidated on drift and receipt-gated',t=>{
  const {root,tmp,fixture}=setup(t);
  execFileSync('git',['init','-q'],{cwd:root});
  execFileSync('git',['remote','add','origin','https://github.com/muonroi/experience-engine.git'],{cwd:root});
  const env={...process.env,HOME:tmp,USERPROFILE:tmp,CODEX_THREAD_ID:sid};
  const d=path.resolve(__dirname,'../../.experience/src');
  const invoke=(name,...args)=>JSON.parse(execFileSync(process.execPath,[d+'/'+name+'.js',...args],{env,cwd:root,encoding:'utf8'}));
  invoke('codex-decision','enable');
  const f=tmp+'/.codex/sessions/2026/12/13/rollout-x-'+sid+'.jsonl';
  fs.mkdirSync(path.dirname(f),{recursive:true});
  fs.writeFileSync(f,fixture(...pair('r',run,red),...pair('g',run,green)).map(x=>JSON.stringify(x)).join('\n')+'\n');
  fs.writeFileSync(tmp+'/green.tap',green);
  invoke('correction-lessons','certify',tmp+'/green.tap');
  const cli=(...args)=>invoke('correction-lessons',...args);
  assert.equal(cli('mine').active,1);
  assert.equal(cli('mine').active,1);
  const hook=(command,extra={})=>execFileSync(process.execPath,['-e',
    "const d=require(process.argv[1]);process.stdout.write(d.guidance(JSON.parse(process.argv[2]),'Bash',{command:process.argv[3]}))",
    d+'/codex-decision.js',JSON.stringify({session_id:sid,cwd:root,hook_event_name:'PreToolUse',...extra}),command],{env,cwd:root,encoding:'utf8'});
  const command='node --check '+target;
  for(const cmd of ['echo '+command,command+' && true',run,'node --check ../example.js','node --check other.js'])assert.equal(hook(cmd),'');
  assert.equal(hook(command,{agent_id:'sub'}),'');
  const snapshot=cli('audit').lessons;
  const {assess}=require('../../tools/exp-correction-report');
  const measured=assess(root,snapshot,{tool:'Edit',input:{file_path:target,new_string:'languageBoundary'},expected:suite+':2'});
  assert.equal(measured.hit,true);
  assert.equal(assess(root,snapshot,{tool:'Edit',input:{file_path:target,new_string:'unrelated change'},expected:null}).hit,true);
  const hint=hook(command);
  assert.match(hint,/EE · Regression/);assert.match(hint,/tests\/example.test.js/);
  assert.equal(hook(command),'');assert.equal(cli('audit').receipts,0);
  const attach=role=>fs.appendFileSync(f,JSON.stringify({type:'response_item',timestamp:new Date().toISOString(),payload:msg(role,hint)})+'\n');
  attach('assistant');assert.equal(cli('audit').receipts,0);
  attach('developer');assert.equal(cli('audit').receipts,1);
  fs.appendFileSync(root+'/'+target,'// drift');assert.equal(cli('audit').active,0);
});

test('repeated user warning needs a verified cooldown case, generic chatter and developer echoes stay silent',t=>{
  const {root,fixture}=setup(t);
  const risk='.experience/src/pretool-risk.js',testFile='tests/pretool-risk.test.js';
  fs.writeFileSync(root+'/'+risk,'module.exports = {};');
  fs.writeFileSync(root+'/'+testFile,"const {claimReminder}=require('../.experience/src/pretool-risk');\ntest('check cooldown',()=>{\n const args={topic: 'deploy'};\n assert.equal(claim({}), false);\n});");
  const cert=mod.certify(root,[green.replace(title,'check cooldown')]);
  const alert='[Experience — risk gate] sensitive-keyword: "deploy"\n';
  const mine=(role,text)=>mod.mine(root,sid,fixture(msg(role,text)),cert).lessons;
  assert.equal(mine('developer',alert.repeat(3)).length,0);
  assert.equal(mine('user',alert).length,0);
  assert.equal(mine('user','noise deploy deploy deploy').length,0);
  assert.equal(mine('user',alert.repeat(3).replaceAll('deploy','sync')).length,0);
  const items=mine('user',alert.repeat(3));
  assert.equal(items.length,1);assert.equal(items[0].source,risk);
  assert.equal(items[0].owner,true);
  assert.equal(mod.mine(root,sid,fixture(msg('user',alert.repeat(3)),...pair('r','node --test '+testFile,red.replace(title,'check cooldown'))),cert).lessons.length,0);
});
test('relevant edits disambiguate rules, unrelated edits, invalid TAP, and escaped workspaces do not',t=>{
  const {root,fixture}=setup(t);
  const other='reject invalid project records whenever scope conflicts';
  fs.appendFileSync(root+'/'+suite,"test('"+other+"',()=>{});\n");
  const cert=mod.certify(root,[green,green.replace(title,other)]);
  const rows=fixture(...pair('a',run,red),...pair('b',run,green),
    ...pair('c',run,red.replace(title,other)),...pair('d',run,green.replace(title,other)));
  const items=mod.mine(root,sid,rows,cert).lessons;
  assert.equal(items.length,2);assert.equal(mod.select(root,items,{command:'node --check '+target}),null);
  assert.equal(mod.select(root,items,{old_string:'invalidProjectRecords'}).line,3);
  assert.equal(mod.select(root,items,{content:'invalidProjectRecords languageBoundary'}),null);
  assert.equal(mod.targetOf(root,'Edit',{file_path:root+'/'+target}),target);
  assert.equal(mod.targetOf(root,'Edit',{file_path:'/tmp/'+target}),null);
  assert.equal(mod.targetOf(root,'Bash',{command:'node --check '+target+'; echo hi'}),null);
  assert.throws(()=>mod.certify(root,[green.replace('# cancelled 0','# cancelled 1')]));
  assert.throws(()=>mod.mine(root,sid,[...rows,{type:'turn_context',payload:{cwd:'/elsewhere'}}],cert));
});

test('single-file edits require relevant change context and a complete top-level TAP plan',t=>{
  const {root,fixture,cert}=setup(t);
  const result=mod.mine(root,sid,fixture(...pair('r',run,red),...pair('g',run,green)),cert);
  const items=result.lessons;
  assert.equal(mod.select(root,items,{file_path:target,old_string:'format timestamp'}),null);
  assert.equal(mod.select(root,items,{file_path:target,new_string:'languageBoundary'}).source,target);
  const nested=green.replace('# pass 1','# pass 4').replace('# tests 1','# tests 4')+'\n1..1';
  assert.equal(mod.certify(root,[nested]).passed.length,1);
  assert.throws(()=>mod.certify(root,[nested.replace('1..1','1..2')]));
});

test('file-only Node worker summaries count toward the plan without certifying another case',t=>{
  const {root}=setup(t);
  const report=green.replace('# tests 1','# tests 2').replace('# pass 1','# pass 2')+
    '\nok 1 - tests/runtime/why-scope.test.js\n1..2';
  assert.equal(mod.certify(root,[report]).passed.length,1);
  assert.throws(()=>mod.certify(root,[report.replace('tests/runtime/why-scope.test.js','forged duplicate')]));
});
