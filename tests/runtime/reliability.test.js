'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createFilter} = require('../../.experience/src/project-scope');
const {formatPoints,applyBudget} = require('../../.experience/src/format');
const {applyNoiseDispositionData} = require('../../.experience/src/hittrack');
const {shouldSuppressForNoise} = require('../../.experience/src/noise');
const point = (data = {}) => ({id:'12345678-abc',score:0.84,_collection:'experience-selfqa',
  payload:{scope_project_slug:'alpha',json:JSON.stringify({confidence:0.8,solution:'Keep both copies.',scope:{project_slug:'alpha',lang:'TypeScript'},...data})}});
test('language follows checkout directory context without treating other files or projects as TypeScript',()=>{
  const meta={project_slug:'alpha',cwd:'D:\\src\\alpha',lang:'TypeScript'};
  const retain=(p,extra={},entry=point())=>createFilter({...meta,...extra},p)([entry],entry._collection).length;
  assert.equal(retain('D:/src/alpha'),1);
  assert.equal(retain('D:/src/alpha/'),1);
  assert.equal(retain('D:/src/alpha/src/app.ts'),1);
  assert.equal(retain('D:/src/alpha/src/app.py'),0);
  assert.equal(retain('D:/src/alpha', {lang:'Python'}),0);
  assert.equal(retain('D:/src/alpha', {project_slug:'beta'}),0);
  assert.equal(retain('D:/src/alpha',{},point({scope:{project_slug:'alpha',lang:'TypeScript',lang_exclude:['typescript']}})),0);
  assert.equal(retain('D:/other/unrelated'),0);
});
test('compact only optional metadata and keep full solution, context, identity and feedback',()=>{
  const p=point({trigger:'When merging',why:'Background '.repeat(90),judgment:'Keep both copies.'});
  const seen=new Map();
  const full=formatPoints([p])[0];
  const compact=formatPoints([p],{lineBudget:800,onLine:(s,item)=>seen.set(s,item)})[0];
  assert.ok(full.length>800);
  assert.ok(compact.length<=800);
  assert.equal(seen.get(compact),p);
  for(const needle of ['Keep both copies.','When merging','[id:12345678 col:experience-selfqa]','exp-feedback.js']) assert.ok(compact.includes(needle));
  const long=point({solution:'Complete sentence. '.repeat(100)});
  assert.deepEqual(applyBudget(formatPoints([long],{lineBudget:800}),800),[]);
  assert.equal(formatPoints([point({superseded:true})],{lineBudget:800}).length,0);
});
test('wrong_task has bounded session impact without global penalties, even without attribution',()=>{
  const x={irrelevantCount:0,scope:{project_slug:'alpha'}};
  for(const sessionId of ['first','second',null])applyNoiseDispositionData('irrelevant','manual','wrong_task',{sessionId,callerContext:{project_slug:'alpha'}})(x);
  assert.equal(x.irrelevantCount,0);
  assert.equal(x.scopeNoiseCounts.wrong_task,3);
  assert.equal(x.betaEvidence,undefined);
  const ask=(sessionId,queryProjectSlug='alpha')=>shouldSuppressForNoise(x,{sessionId,queryProjectSlug}).suppress;
  assert.equal(ask('first'),true);
  assert.equal(ask('first','beta'),false);
  assert.equal(ask('new'),false);
  assert.equal(ask(null),false);
  x.noiseContextHistory[0].ts='2001-01-01T00:00:00Z';
  assert.equal(ask('first'),false);
  applyNoiseDispositionData('irrelevant','manual','stale_rule')(x);
  assert.equal(x.irrelevantCount,1);
});

test('worktree eligibility for scoped edits and exact build commands, never a validated hit',()=>{
  const { assessHintUsage,filterByActionRelevance }=require('../../.experience/src/intercept');
  const cwd='D:/sources/Core/alpha/.claude/worktrees/cost-control';
  const msys='/d'+cwd.slice(2);
  const meta={cwd:cwd.replaceAll('/','\\'),project_slug:'alpha',lang:'TypeScript'};
  const surface={scope:{project_slug:'alpha',lang:'TypeScript'},projectSlug:'alpha'};
  const call=(command,ctx=meta)=>assessHintUsage(surface,'Bash',{command},ctx);
  const edit=(file_path,ctx=meta)=>assessHintUsage(surface,'Edit',{file_path},ctx);
  for(const command of ['npm test','cd '+msys+' && npm test','cd "'+cwd+'" && npx vitest run']){
    const result=call(command);
    assert.equal(result.eligible,true,command);
    assert.equal(result.touched,false);
  }
  const p=point();
  assert.equal(createFilter(meta,msys)([p],p._collection).length,1);
  assert.equal(createFilter(meta,msys+'-other')([p],p._collection).length,0);
  assert.equal(createFilter(meta,msys+'/x.py')([p],p._collection).length,0);
  const local=edit('src/tools/registry.ts');
  assert.equal(local.reason,'localFile');
  assert.equal(local.touched,false);
  assert.equal(filterByActionRelevance([p],p._collection,'Edit',{file_path:'src/tools/registry.ts'},meta).kept.length,1);
  for (const path of ['../foreign/src/tools.ts',cwd+'-other/src/tools.ts','src/app.py','/tmp/foreign/app.ts','C:/sources/Core/alpha/src/a.ts','src/../../foo.ts']){
    const result=edit(path);
    assert.ok(!result.eligible && !result.touched, path);
  }
  for (const command of ['cd '+msys+'-other && npm test','ssh host npm test','npm test && cd ../other','cd ../sibling && npm test','cd '+msys+' && npm test; echo x'])
    assert.ok(!call(command).eligible,command);
  assert.ok(!edit('src/tools/app.ts',{...meta,project_slug:'other'}).eligible);
  assert.ok(!call('npm test',{...meta,cwd:cwd+'/.claude/worktrees/x'}).eligible);
});

test('only recorded active searches are discounted from passive probation',()=>{
  const {getSurfaceCountForProbation,isProbationaryT2Candidate}=require('../../.experience/src/scoring');
  for(const bad of [undefined,9,-1,'5',2.5]) assert.equal(getSurfaceCountForProbation({surfaceCount:7,activeRecallCount:bad}),7);
  const base={hitCount:1,validatedCount:1,surfaceCount:7,confidence:0.54};
  assert.equal(isProbationaryT2Candidate(point(base)),false);
  assert.equal(isProbationaryT2Candidate(point({...base,activeRecallCount:3})),true);
  assert.equal(isProbationaryT2Candidate(point({...base,activeRecallCount:2})),false);
  assert.equal(isProbationaryT2Candidate(point({...base,activeRecallCount:3,ignoreCount:1})),false);
});
