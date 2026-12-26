'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ee-fallback-'));
process.env.HOME=process.env.TMPDIR=home;
process.env.EXPERIENCE_CONFIG_PATH=path.join(home,'config.json');
process.env.EXPERIENCE_ACTIVITY_LOG=path.join(home,'activity');
fs.writeFileSync(process.env.EXPERIENCE_CONFIG_PATH,'{}');
test.after(()=>fs.rmSync(home,{recursive:true,force:true}));
const emb=require('../../.experience/src/embedding'), db=require('../../.experience/src/qdrant');
const ht=require('../../.experience/src/hittrack'), graph=require('../../.experience/src/graph');
const core=require('../../.experience/experience-core');
const original=emb.getEmbedding;
const query='cache invalidation after workspace switch';
const project='example';
let data,seen,searches,dense,edges;
function point(n,extra={},flat=project){
 const d={trigger:query,solution:'Check the workspace identifier before cache invalidation '+n,
   confidence:0.95,hitCount:4,scope:{project_slug:project},createdFrom:'seed-memory-import',...extra};
 return {id:String(n).padStart(8,'0'),_collection:'experience-selfqa',score:90,
   payload:{scope_project_slug:flat,text_search:query,json:JSON.stringify(d)}};
}
const recall=(command=query,slug=project,options={},signal)=>core.interceptWithMeta('UserPrompt',
  {command,_promptHook:true},signal,{project_slug:slug},{recallMode:true,projectFirst:true,fast:true,...options});
const edit=()=>core.interceptWithMeta('Edit',{file_path:'/repos/example/src/cache.ts',new_string:'// '+query},
 undefined,{project_slug:project,sourceKind:'codex-hook',sourceRuntime:'codex-windows',cwd:'/repos/example'},
 {fast:true,skipRoute:true});
test.beforeEach(()=>{
 data=[point(1)];seen=[];searches=[];dense=edges=0;
 delete process.env.EXPERIENCE_PASSIVE_GUIDE_FALLBACK;
 emb.getEmbedding=async()=>null;
 db.searchCollection=async()=>{dense++;return []};
 db.searchCollectionSparse=async(name,q,n,s,filter)=>{
   searches.push(filter);return name==='experience-selfqa'?structuredClone(data):[];
 };
 db.searchCollectionLexical=async()=>[];
 graph.getEdgesForId=()=>{edges++;return []};
 ht.recordSurface=async(c,id)=>seen.push(id);
 ht.incrementIgnoreCount=async()=>{};
});

test('missing embeddings use corroborated local text and keep confidence and scope gates',async()=>{
 data.push(point(2,{},'foreign'),point(3,{_projectSlug:'foreign'}),point(4,{superseded:true}),
   point(5,{confidence:0.01}),point(6,{irrelevantCount:4}),point(7,{scope:{project_slug:project,project_exclude:[project]}}),
   point(8,{trigger:'cache',solution:'unrelated'}),point(9,{},null),point(10,{nodeKind:'project-guide'}));
 const result=await recall();
 assert.equal(result?.retrievalMode,'project-lexical');
 assert.deepEqual(seen,['00000001']);
 assert.equal(dense,0);
 assert.ok(searches.every(f=>f.must.some(c=>c.key==='scope_project_slug'&&c.match?.value===project)));
 assert.equal(edges,1,'only surface metadata may read graph edges');
});
test('strict fallback still rejects one-word matches, global rows and conflicting tags',async()=>{
 data.push(point(2,{scope:{project_slug:'any'}}),point(3,{scope:{project_slug:'wrong'}}));
 assert.equal(await recall('cache cache',project,{strictProject:true}),null);
 assert.equal((await recall(query,project,{strictProject:true})).surfacedIds.length,1);
 assert.deepEqual(seen,['00000001']);
});
test('unscoped, broad, cancelled and unapproved passive requests stay closed',async()=>{
 for (const slug of ['any','unknown',null]) assert.equal(await recall(query,slug),null);
 assert.equal(await recall(query,project,{projectFirst:false}),null);
 assert.equal(await recall(query,project,{},AbortSignal.abort()),null);
 assert.equal(await edit(),null);
 assert.equal(searches.length,0);
});
test('only opted-in project guides survive passive fallback',async()=>{
 process.env.EXPERIENCE_PASSIVE_GUIDE_FALLBACK='1';
 const guide={nodeKind:'project-guide',provenance:{source:'memory:project-source'},scope:{project_slug:project,lang:'TypeScript',topicGroups:[['cache'],['invalidation']]}};
 data.push(point(2,guide),point(3,{...guide,scope:{...guide.scope,topicGroups:[['cache'],['network']]}}));
 assert.deepEqual((await edit())?.surfacedIds.map(p=>p.id),['00000002']);
 assert.deepEqual(seen,['00000002']);
});
test('text index is usable without sparse support and the next healthy call uses vectors',async()=>{
 db.searchCollectionSparse=async()=>[];
 db.searchCollectionLexical=async name=>name==='experience-selfqa'?[point(1)]:[];
 assert.equal((await recall())?.retrievalMode,'project-lexical');
 emb.getEmbedding=async()=>[0.1];
 assert.equal((await recall()).retrievalMode,undefined);
 assert.ok(dense>0);
});
test('cancel during lexical search suppresses all records',async()=>{
 const ctrl=new AbortController();
 db.searchCollectionSparse=async()=>{ctrl.abort();return [point(1)]};
 assert.equal(await recall(query,project,{},ctrl.signal),null);
 assert.deepEqual(seen,[]);
});
test('aborted callers do not start an embedding or retry',async t=>{
 let calls=0;
 t.mock.method(globalThis,'fetch',async()=>{calls++;throw Error('unexpected request')});
 assert.equal(await original('never start',AbortSignal.abort()),null);
 assert.equal(calls,0);
});
test('a stalled provider reserves time for the fallback before the hook deadline',async()=>{
 let child;
 emb.getEmbedding=async(q,signal)=>{child=signal;return new Promise(()=>{})};
 const res=await Promise.race([recall(),new Promise(resolve=>setTimeout(()=>resolve(null),3700).unref())]);
 assert(child?.aborted);
 assert.equal(res?.retrievalMode,'project-lexical');
});

test('provider exception can recover, but a second index failure stays unavailable',async()=>{
 emb.getEmbedding=async()=>{throw Error('offline')};
 assert.equal((await recall())?.retrievalMode,'project-lexical');
 db.searchCollectionSparse=async()=>{throw Error('offline')};
 assert.equal(await recall(),null);
 assert.deepEqual(seen,['00000001']);
});
test('cancel during retry backoff prevents retry and secondary provider calls',async t=>{
 const ctrl=new AbortController();
 let calls=0;
 t.mock.method(globalThis,'fetch',async()=>{calls++;setTimeout(()=>ctrl.abort(),5);throw Error('offline')});
 assert.equal(await original('abort-backoff',ctrl.signal),null);
 assert.equal(calls,1);
});
