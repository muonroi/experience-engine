'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ee-pair-'));
process.env.HOME = process.env.TMPDIR = dir;
process.env.EXPERIENCE_ACTIVITY_LOG = path.join(dir, 'events');
process.env.EXPERIENCE_QDRANT_URL = 'http://127.0.0.1:1';
const { buildQuery } = require('../../.experience/src/utils');
const { inputHash } = require('../../.experience/src/tool-outcome');
const { readSessionTrack } = require('../../.experience/src/session');
const { stashSurfacedHints, reconcilePendingHints } = require('../../.experience/src/intercept');
const activity = require('../../.experience/src/activity');
const events = [];
activity.activityLog = x => events.push(x);
test.after(() => fs.rmSync(dir,{recursive:true,force:true}));

test('performance intent survives C# keyword extraction without copying private text', () => {
  const edit = new_string => buildQuery('Edit', {file_path:'/repos/example/Run.cs',new_string});
  const q = edit('// profile PDF allocation and peak RSS in a Docker benchmark PRIVATE_LITERAL');
  assert.match(q, /\ballocation\b/i);
  assert.match(q, /\brss\b/i);
  assert.match(q, /\bbenchmark\b/i);
  assert.doesNotMatch(q, /PRIVATE_LITERAL|object mapping/);
  assert.match(edit('public sealed class OrderProfile : Profile { }'), /object mapping/);
  assert.match(edit('using AutoMapper;'), /object mapping/);
  assert.doesNotMatch(edit('class ProfileController { }'), /object mapping/);
  const shell = command => buildQuery('Bash',{command});
  assert.doesNotMatch(shell('dotnet test tests/Service/Reports.csproj'), /service management/);
  assert.match(shell('service nginx status'), /service management/);
  assert.match(shell('dotnet run --project bench -- --profile allocation --peak-rss'), /allocation/);
  assert.match(shell('dotnet test tests/Service/Reports.csproj'), /running tests/);
});

const hint = {collection:'experience-principles', id:'shared',scope:null};
const cmd = {command:'dotnet test Service/Project.csproj'};
const docs = {command:'cat README.md'};
const context = (session, id, input=cmd) => ({sourceSession:session, sourceRuntime:'codex-windows',
  cwd:'/repos/example', toolUseId:id, inputHash:inputHash('Bash',input)});
const pending = meta => Object.values(readSessionTrack(meta).pending);

test('unrelated or reordered post events never vote on a stashed call', async () => {
  const meta = context('interleaved','first');
  stashSurfacedHints([hint],meta);
  stashSurfacedHints([hint],meta);
  assert.equal(pending(meta).length,1);
  for(const other of [context('interleaved','other'),context('interleaved','first',docs),
    {...meta,sourceRuntime:'other'}, {...meta,toolUseId:null}]) {
    await reconcilePendingHints([], 'Bash', docs, other);
    assert.equal(pending(meta)[0]?.noTouchCount,0);
  }
  const second=context('interleaved','second',docs);
  stashSurfacedHints([hint],second);
  assert.equal(pending(meta).length,2);
  await reconcilePendingHints([hint],'Bash',docs,second);
  assert.equal(pending(meta).length,1);
  await reconcilePendingHints([], 'Bash',cmd,meta);
  assert.equal(pending(meta).length,0);
  await reconcilePendingHints([hint], 'Bash',cmd,meta);
  assert.equal(pending(meta).length,0);
  assert.equal(events.filter(x=>x.op==='feedback'||x.op==='implicit-unused').length,0);
  assert.equal(events.filter(x=>x.op==='implicit-unverified').length,1);
});

test('a mismatching input on the same call ID is never credited as a touch',async()=>{
  const meta=context('same-id','abc');
  stashSurfacedHints([hint],meta);
  await reconcilePendingHints([], 'Bash',{command:'dotnet build'},context('same-id','abc',{command:'dotnet build'}));
  assert.equal(pending(meta).length,1);
  await reconcilePendingHints([], 'Bash',cmd,meta);
  assert.equal(pending(meta).length,0);
});

test('HTTP hooks pair a Codex call even when the client echoes no hints',async()=>{
  const core = require('../../api/config').loadExperienceCore();
  const hooks = require('../../api/handlers/hooks');
  const { Readable } = require('node:stream');
  const before = core.interceptWithMeta;
  const body = { sourceSession:'http-1',sourceRuntime:'codex-windows',sourceKind:'codex-hook',
    toolName:'Bash', toolInput:cmd, cwd:'/repos/example', toolUseId:'a' };
  const invoke = async (fn,payload) => {
    let result;
    await fn(Readable.from([Buffer.from(JSON.stringify(payload))]),{
      writeHead: code=>assert.equal(code,200), end:text=>{result=JSON.parse(text);}
    });
    return result;
  };
  try {
    core.interceptWithMeta = async()=>({suggestions:'check results',surfacedIds:[hint]});
    await invoke(hooks.handleIntercept,body);
    assert.ok(pending(body)[0].owner);
    const post = {...body,toolOutput:{output:'ok'},hookEvent:'PostToolUse',surfacedIds:[]};
    for (const id of ['b','c','d']) {
      await invoke(hooks.handlePostTool,{...post,toolUseId:id,toolInput:docs});
    }
    assert.equal(pending(body)[0].noTouchCount,0);
    const paired=await invoke(hooks.handlePostTool,post);
    assert.equal(paired.reconcile.touched[0].id,hint.id);
    assert.equal(pending(body).length,0);
  } finally {core.interceptWithMeta=before;}
});
