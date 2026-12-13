'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {execFileSync,execSync}=require('node:child_process');
const cli=path.resolve(__dirname,'../bin/experience-engine.js');

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ee native ')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const env={...process.env,HOME:home,USERPROFILE:home,XDG_CONFIG_HOME:home,PATH:path.dirname(process.execPath)};
  for(const k of ['EXP_SELECTED_AGENTS','EXPERIENCE_CONFIG_PATH','EXP_REGISTER_MODE']) delete env[k];
  const run=(...args)=>execFileSync(process.execPath,[cli,...args],{env,cwd:home,encoding:'utf8'});
  const init=(...args)=>run('init','--server','http://127.0.0.1:1','--yes',...args);
  const status=()=>JSON.parse(run('client','status')).agents;
  const file=path.join(home,'.gemini/config/hooks.json');
  const read=()=>JSON.parse(fs.readFileSync(file,'utf8'));
  const write=(s)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,s)};
  return {home,env,init,status,file,read,write};
}

test('fresh install detects native AGY, wires each CLI once and reads back configuration',t=>{
  const f=fixture(t);
  fs.mkdirSync(path.join(f.home,'.gemini/antigravity-cli'),{recursive:true});
  fs.mkdirSync(path.join(f.home,'.codex'));
  fs.writeFileSync(path.join(f.home,'.codex/config.toml'),'[features]\nother = true\n[projects]\n');
  f.write(JSON.stringify({partner:{PreInvocation:[{command:'untouched'}]}}));
  assert.match(f.init(),/agy=registered/);
  const first=f.read();
  assert.equal(first.partner.PreInvocation[0].command,'untouched');
  assert.equal(first.hooks,undefined);
  const group=first['ee-native'];
  assert.deepEqual(Object.keys(group).sort(),['PostToolUse','PreInvocation','SessionStart']);
  assert.equal(group.PostToolUse[0].matcher,'run_command|write_file|edit_file');
  assert.match(group.SessionStart[0].command,/--project-brief/);
  assert.match(fs.readFileSync(path.join(f.home,'.codex/config.toml'),'utf8'),/\[features\]\ncodex_hooks = true\nother = true\n\[projects\]/);
  assert.deepEqual(f.status(),{claude:'registered',codex:'registered',agy:'registered'});
  f.init();
  assert.deepEqual(f.read(),first);
  const native=path.join(f.home,'.experience/src/agy-decision.js');
  const out=execSync(group.PreInvocation[0].command,{env:f.env,encoding:'utf8',
    input:JSON.stringify({hookEventName:'PreInvocation',conversationId:'test',workspacePaths:[f.home],cwd:f.home})});
  assert.deepEqual(JSON.parse(out),{});
  fs.unlinkSync(native);
  assert.equal(f.status().agy,'incomplete');
});

test('explicit selectors, existing-only upgrade and disabled Codex are respected',t=>{
  const f=fixture(t);
  f.init('--agents','claude');
  assert.equal(fs.existsSync(f.file),false);
  fs.mkdirSync(path.join(f.home,'.gemini/antigravity-cli'),{recursive:true});
  f.init();
  assert.equal(fs.existsSync(f.file),false);
  fs.mkdirSync(path.join(f.home,'.codex'));
  fs.writeFileSync(path.join(f.home,'.codex/config.toml'),'[features]\ncodex_hooks = false\n');
  f.init('--agents','codex,agy');
  assert.equal(f.status().codex,'disabled');
  const toml=path.join(f.home,'.codex/config.toml');
  fs.writeFileSync(toml,'[features]\nhooks = false # disabled by user\n');
  f.init('--agents','codex');
  assert.equal(f.status().codex,'disabled');
  assert.equal(fs.readFileSync(toml,'utf8'),'[features]\nhooks = false # disabled by user\n');
  fs.writeFileSync(toml,'[features]\nhooks = true\n');
  assert.equal(f.status().codex,'registered');
  assert.equal(f.status().agy,'registered');
  assert.equal(f.status().claude,'registered');
  assert.equal(fs.existsSync(path.join(f.home,'.antigravity/hooks.json')),false);
});

test('shared profiles preserve native pilot and refuse malformed or conflicting data',t=>{
  const f=fixture(t);
  f.init('--agents','agy');
  const old=f.read()['ee-native'];
  old.SessionStart[0].command=old.PreInvocation[0].command;
  fs.unlinkSync(f.file);
  const shared=path.join(f.home,'shared.json');
  fs.writeFileSync(shared,JSON.stringify({'ee-shipd-decisions':old,other:{}}));
  fs.symlinkSync(shared,f.file);
  f.init('--agents','agy');
  assert.deepEqual(f.read(),{'ee-shipd-decisions':old,other:{}});
  assert.equal(f.status().agy,'registered');
  for(const [raw,state] of [['{','invalid'],['[]','invalid'],['{"ee-native":{"SessionStart":[{"command":"custom"}]}}','conflict']]){
    f.write(raw);
    assert.match(f.init('--agents','agy'),new RegExp('agy='+state));
    assert.equal(fs.readFileSync(shared,'utf8'),raw);
  }
  assert.ok(fs.lstatSync(f.file).isSymbolicLink());
});

test('native executable detection never runs the discovered CLI',t=>{
  const f=fixture(t);
  const bin=path.join(f.home,'.local/bin');
  fs.mkdirSync(bin,{recursive:true});
  fs.writeFileSync(path.join(bin,process.platform==='win32'?'agy.cmd':'agy'),'echo bad > ran',{mode:0o755});
  f.init();
  assert.equal(f.status().agy,'registered');
  assert.equal(fs.existsSync(path.join(f.home,'ran')),false);
  assert.equal(f.status().codex,'registered');
});

test('installed AGY session brief sends scoped metadata only, respects control and fails quietly',t=>{
  const f=fixture(t);
  f.init('--agents','agy');
  fs.mkdirSync(path.join(f.home,'.git'));
  fs.writeFileSync(path.join(f.home,'.git/config'),'[remote "origin"]\nurl = https://example.invalid/team/sample.git\n');
  const file=path.join(f.home,'stub.cjs');
  fs.writeFileSync(file,[
    "const remote=require('./.experience/remote-client');",
    "remote.postJsonForHook=async (endpoint,body,options)=>{",
    "  process.stderr.write(JSON.stringify({endpoint,body,timeout:options.timeoutMs}));",
    "  if(process.env.REPLY==='offline')throw new Error('offline');",
    "  return {text:'context',experiment:{arm:process.env.REPLY}};",
    "};",
  ].join('\n'));
  const call=(reply,extra={})=>{
    const p=require('node:child_process').spawnSync(process.execPath,
      ['--require',file,'.experience/src/agy-decision.js','--project-brief'],
      {cwd:f.home,env:{...f.env,REPLY:reply},encoding:'utf8',input:JSON.stringify({
        hookEventName:'SessionStart',conversationId:reply,workspacePaths:[f.home],cwd:f.home,
        toolCall:{args:{CommandLine:'private'}},lastUserInput:'private',...extra,
      })});
    assert.equal(p.status,0,p.stderr);
    return {out:JSON.parse(p.stdout),request:p.stderr?JSON.parse(p.stderr):null};
  };
  assert.deepEqual(call('treatment'),{
    out:{injectSteps:[{systemMessage:{systemMessage:'context'}}]},
    request:{endpoint:'/api/project-brief',body:{project:'sample',limit:5,sourceSession:'agy:treatment',sourceRuntime:'antigravity'},timeout:1800},
  });
  assert.deepEqual(call('control').out,{});
  assert.deepEqual(call('offline').out,{});
  assert.deepEqual(call('skip',{isSubagent:true}),{out:{},request:null});
  assert.deepEqual(call('skip',{hookEventName:'PreInvocation'}),{out:{},request:null});
});

test('linked runtime can report its canonical registration without rewriting shared files',t=>{
  const f=fixture(t);
  f.init('--agents','agy');
  const runtime=path.join(f.home,'.experience');
  const common=path.join(f.home,'shared-runtime');
  fs.renameSync(runtime,common);
  fs.symlinkSync(common,runtime,'dir');
  f.write(JSON.stringify(f.read()).replaceAll('/.experience/', '/shared-runtime/'));
  assert.equal(f.status().agy,'registered');
  const marker=path.join(common,'src/agy-decision.js');
  fs.writeFileSync(marker,'preserve me');
  const result=require('node:child_process').spawnSync(process.execPath,
    [cli,'init','--remote','--yes','--agents','agy'],{env:f.env,cwd:f.home,encoding:'utf8'});
  assert.equal(result.status,1);
  assert.match(result.stderr,/owning profile/);
  assert.equal(fs.readFileSync(marker,'utf8'),'preserve me');
});
