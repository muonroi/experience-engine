'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ee-learning-'));
process.env.EXPERIENCE_CONFIG_PATH = path.join(dir,'config.json');
process.env.EXPERIENCE_ACTIVITY_LOG = path.join(dir,'activity');
process.env.HOME = dir;
const cfg = require('../../.experience/src/config');
const env = 'EXPERIENCE_PREFER_FALLBACK';
function configure(x) {
  fs.writeFileSync(process.env.EXPERIENCE_CONFIG_PATH,JSON.stringify(x));
  cfg.refreshConfig();
}
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
test('operator failover uses a complete separate route and never rewrites config',()=>{
  const input={brainProvider:'custom',brainModel:'main',brainExtractModel:'extract',
    brainFallback:'siliconflow',brainFallbackKey:'example',brainFallbackModel:'alternate',
    brainFallbackEndpoint:'https://api.siliconflow.com/v1/chat/completions'};
  configure(input);
  assert.equal(cfg.getBrainModel(),'main');
  process.env[env]='1';
  try{
    cfg.refreshConfig();
    for(const source of ['general','extract','evolve']){
      const route=cfg.resolveBrainTarget(source);
      assert.equal(route.model,'alternate');
      assert.equal(route.provider,'siliconflow');
      assert.equal(route.key,'example');
      assert.equal(route.endpoint,input.brainFallbackEndpoint);
    }
    assert.equal(cfg.resolveBrainFallbackTarget(),null);
    assert.deepEqual(JSON.parse(fs.readFileSync(process.env.EXPERIENCE_CONFIG_PATH)),input);
    configure({...input,brainFallbackKey:''});
    assert.equal(cfg.getBrainModel(),'main');
    configure({...input,brainFallbackEndpoint:'https://other.invalid/v1/chat/completions'});
    assert.equal(cfg.getBrainModel(),'main');
  }finally{delete process.env[env];configure({});}
});
test('validated, owner-only task mismatches can be recalled with specific evidence',()=>{
  const fmt=require('../../.experience/src/format');
  const scope=require('../../.experience/src/project-scope');
  const data={scope:{project_slug:'alpha'},validatedCount:3,hitCount:3,confidence:.8,
    solution:'Compare the requested budget with formatted messages and pending deliveries.',
    irrelevantCount:3,noiseReasonCounts:{wrong_task:3}};
  const query='formatted messages budget';
  function result(extra={},slug='alpha',q=query,score=.8,overrides={}){
    const p={id:'abc',score,_collection:'experience-behavioral',payload:{scope_project_slug:'alpha',json:JSON.stringify({...data,...extra})},...overrides};
    const hits=scope.createFilter({project_slug:slug},'',true,false,q)([p],p._collection);
    return fmt.formatPoints(hits,{skipSearchScoreGate:true}).length;
  }
  assert.equal(result(),1);
  assert.equal(result({},'beta'),0);
  assert.equal(result({},'alpha','unrelated action'),0);
  assert.equal(result({},'alpha',query,.45),0);
  assert.equal(result({},'alpha',query,.91,{_lexicalOnly:true}),0);
  for(const change of [{superseded:true},{validatedCount:0},{noiseReasonCounts:{wrong_task:2,stale_rule:1}},
    {noiseReasonCounts:{wrong_task:2}},{scope:{project_slug:'alpha',project_exclude:['alpha']}}])assert.equal(result(change),0);
});
test('fresh lessons write sparse and dense, avoid cross-project merge, fail on HTTP rejection',async()=>{
  configure({qdrantUrl:'http://127.0.0.1:1',embedProvider:'ollama'});
  const qr=require('../../.experience/src/qdrant');
  const embedding=require('../../.experience/src/embedding');
  const ev=require('../../.experience/src/evolution');
  const qa={trigger:'Using a project cache',question:'How should entries be stored?',solution:'Key by project name and package version.'};
  const old=global.fetch;
  const prev=embedding.EMBED_PROVIDERS.ollama;
  embedding.EMBED_PROVIDERS.ollama={fn:async()=>({vector:[.4,.3,.2,.1]})};
  let fail=false, saved;
  global.fetch=async(url,opts={})=>{
    if(opts.method==='PUT'){
      saved=JSON.parse(opts.body).points[0];
      return Response.json({result:{status:'completed'}},{status:fail?503:200});
    }
    if(url.endsWith('/query'))return Response.json({result:{points:[{id:'other',score:1,payload:{json:JSON.stringify({...qa,scope:{project_slug:'beta'}})}}]}});
    if(url.endsWith('/scroll'))return Response.json({result:{points:[]}});
    return Response.json({result:{config:{params:{sparse_vectors:{text_bm25:{}}}}}});
  };
  try{
    qr.resetQdrantCheck();
    assert.equal((await ev.storeExperience(qa,null,'alpha')).stored,true);
    assert.notEqual(saved.id,'other');
    assert.ok(saved.payload.text_search.includes('cache'));
    assert.ok(saved.vector.text_bm25.indices.length);
    assert.equal(saved.vector[''].length,4);
    fail=true;
    await assert.rejects(ev.storeExperience(qa,null,'alpha'),/503/);
  }finally{global.fetch=old;embedding.EMBED_PROVIDERS.ollama=prev;}
});

test('compact CLI edits and structured Bash retries retain evidence without treating examples as commands',()=>{
  const ctx=require('../../.experience/src/context');
  const normalize=blocks=>ctx.normalizeCliTranscript(blocks.join('\n\n'));
  const edits=normalize(['[Tool call]: edit_file(file_path="src/cache.ts", old_string="a", new_string="b")',
    '[Tool result from edit_file]: done','[User]: Wrong, use the workspace key instead.',
    '[Tool call]: edit_file(file_path="src/cache.ts", old_string="b", new_string="c")',
    '[Tool result from edit_file]: done']);
  const correction=ctx.detectExperience(edits).find(e=>e.type==='user_correction');
  assert.ok(correction);
  assert.ok(correction.evidence.files_touched.includes('src/cache.ts'));
  assert.equal(ctx.detectExperience(edits.replace('User: Wrong, use the workspace key instead.', 'User: Thank you.')).length,0);
  const shell=normalize(['[Tool call]: bash(command="npm run build --workspace api")',
    '[Tool result from bash]: {"type":"json","value":{"exitCode":2,"stdout":""}}',
    '[Tool call]: bash(command="npm run build --workspace api")',
    '[Tool result from bash]: {"exit_code":0,"stdout":"0 tests failed"}']);
  assert.deepEqual(ctx.parseToolEvents(shell.split('\n')).map(x=>x.success),[false,true]);
  assert.ok(ctx.detectExperience(shell).some(e=>e.type==='trap'));
  assert.deepEqual(ctx.detectExperience(normalize(['[User]: Can you inspect this?', '[Tool call]: read_file(file_path="data.json")',
    '[Tool result from read_file]: {"exitCode":1}'])),[]);
});

test('failed or missing writes can retry and a different project can learn the same correction',async t=>{
  const {extractFromSession}=require('../../.experience/src/intercept');
  const brain=require('../../.experience/src/brain-llm');
  const evolution=require('../../.experience/src/evolution');
  const calls=[];
  t.mock.method(brain,'extractQA',async()=>({trigger:'A shared cache returns stale entries', question:'How do we scope the cache?',solution:'Include the workspace identifier in the cache key.'}));
  t.mock.method(evolution,'storeExperience',async(qa,domain,project)=>{
    calls.push(project);
    if(calls.length===1)throw Error('simulated transport failure');
    return {stored:calls.length!==2};
  });
  const transcript='ToolCall Edit: src/cache.ts\nToolOutput: done\nUser: Wrong, use the workspace key instead.\nToolCall Edit: src/cache.ts\nToolOutput: done';
  const run=project_slug=>extractFromSession(transcript,'/repos/'+project_slug,{project_slug});
  assert.equal(await run('alpha'),0);
  assert.equal(await run('alpha'),0);
  assert.equal(await run('alpha'),1);
  assert.equal(await run('alpha'),0);
  assert.equal(await run('beta'),1);
  assert.deepEqual(calls,['alpha','alpha','alpha','beta']);
});
