'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ee-shared-'));
process.env.HOME = process.env.TMPDIR = dir;
process.env.EXPERIENCE_CONFIG_PATH = path.join(dir, 'config.json');
process.env.EXPERIENCE_ACTIVITY_LOG = path.join(dir, 'activity');
fs.writeFileSync(process.env.EXPERIENCE_CONFIG_PATH, '{}');
test.after(() => fs.rmSync(dir,{recursive:true,force:true}));
const emb = require('../../.experience/src/embedding');
const db = require('../../.experience/src/qdrant');
const ht = require('../../.experience/src/hittrack');
const graph = require('../../.experience/src/graph');
const core = require('../../.experience/experience-core');
const query = 'dotnet test verdicts from verbatim xunit summary';
const col = 'experience-principles';
function point(id, more={}, flat={}) {
  const data = {question:query,solution:'Read the full verbatim xunit summary and check counts '+id,
    scope:null,createdFrom:'seed-memory-import',provenance:{kind:'memory-import'},confidence:0.86, ...more};
  return {id:String(id).padStart(8,'0'),score:30,
    payload:{text_search:query,json:JSON.stringify(data),...flat}};
}
let items,seen,requests,dense;
const run = (command=query,project_slug=null,opts={},signal) => core.interceptWithMeta('UserPrompt',
  {command,_promptHook:true},signal,{project_slug,sourceKind:'recall-api'},
  {recallMode:true,fast:true,projectFirst:true,allowSharedText:true,collectDisplayOrder:true,...opts});
test.beforeEach(()=>{
  seen=[]; requests=[]; dense=0; items=[point(1)];
  emb.getEmbedding=async()=>null;
  db.searchCollection=async()=>{dense++;return []};
  db.searchCollectionSparse=async(name,q,n,s,filter)=>{
    requests.push({name,filter});
    return name===col?structuredClone(items):[];
  };
  db.searchCollectionLexical=async()=>[];
  graph.getEdgesForId=()=>[];
  ht.recordSurface=async(_,id)=>seen.push(id);
  ht.incrementIgnoreCount=async()=>{};
});
test('outage accepts only strong shared principles and omits graph neighbors',async()=>{
  items.push(point(2,{scope:{project_slug:'foreign'}}),point(3,{_projectSlug:'foreign'}),
    point(4,{}, {scope_project_slug:'foreign'}),point(5,{scope:{projectSlug:'foreign'}}),
    point(6,{scope:{project_source:'foreign'}}),point(7,{scope:{repos:['private']}}),
    point(8,{scope:{lang:'C#'}}),point(9,{superseded:true}),point(10,{confidence:0.01}),
    point(11,{nodeKind:'project-guide'}),point(12,{provenance:{kind:'session-extractor'}}),
    point(13,{irrelevantCount:5}),point(14,{scope:'bad'}),point(15,{scope:{project_exclude:['other']}}),
    point(16,{question:'unrelated topic'}),point(17,{}, {json:'bad'}));
  let edges=0;
  graph.getEdgesForId=()=>[{target:'other',source:'00000001'}];
  db.fetchPointById=async()=>{edges++;return point(99)};
  const r=await run();
  assert.equal(r?.retrievalMode,'shared-lexical');
  assert.deepEqual(seen,['00000001']);
  assert.equal(edges,0);
  assert.equal(dense,0);
  assert.equal(requests.length,1);
  assert.equal(requests[0].name,col);
  assert.ok(requests[0].filter.must.some(x=>x.should?.some(c=>c.is_empty?.key==='scope_project_slug')));
});
test('explicit broad respects shared constraints even with a caller project',async()=>{
  items.push(point(2,{scope:{project_slug:'local'}}));
  assert.equal((await run(query,'local',{projectFirst:false}))?.retrievalMode,'shared-lexical');
  assert.deepEqual(seen,['00000001']);
});
test('opt-out, malformed identity, strict and nonspecific requests cannot use shared backup',async()=>{
  for(const q of ['auth','summary summary summary','test the from this with','test xunit'])assert.equal(await run(q),null);
  for(const p of ['unknown','*','any','bad/project'])assert.equal(await run(query,p),null);
  assert.equal(await run(query,null,{allowSharedText:false}),null);
  assert.equal(await run(query,null,{strictProject:true}),null);
  assert.equal(await run(query,null,{},AbortSignal.abort()),null);
  assert.equal(requests.length,0);
});
test('full text rescues an unavailable sparse index',async()=>{
  db.searchCollectionSparse=async()=>[];
  db.searchCollectionLexical=async name=>name===col?[point(1)]:[];
  assert.equal((await run())?.retrievalMode,'shared-lexical');
  assert.deepEqual(seen,['00000001']);
});
test('healthy retrieval preserves normal search and honors caller cancellation',async()=>{
  emb.getEmbedding=async()=>[0.5];
  assert.equal((await run()).retrievalMode,undefined);
  assert.equal(dense,3);
  seen=[];
  const c=new AbortController();
  emb.getEmbedding=async()=>null;
  db.searchCollectionSparse=async()=>{c.abort();return [point(1)]};
  assert.equal(await run(query,null,{},c.signal),null);
  assert.deepEqual(seen,[]);
});
test('a slow healthy result still wins after a shared text miss',async()=>{
  items=[];
  emb.getEmbedding=async()=>new Promise(resolve=>setTimeout(()=>resolve([0.5]),3100));
  const r=await run();
  assert.ok(requests.length>=4);
  assert.equal(r?.retrievalMode,undefined);
  assert.equal(dense,3);
});


test('a suppressed text candidate must not cancel the viable dense path',async()=>{
  items=[point(2,{ignoreCount:20,hitCount:0})];
  emb.getEmbedding=async()=>new Promise(resolve=>setTimeout(()=>resolve([0.5]),3000));
  const result=await run();
  assert.ok(result);
  assert.equal(result.retrievalMode,undefined);
  assert.equal(dense,3);
  assert.deepEqual(seen,[]);
});
