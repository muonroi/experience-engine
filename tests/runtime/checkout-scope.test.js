'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const scope = require('../../.experience/src/project-scope');
const intercept = require('../../.experience/src/intercept');
const memory = require('../../.experience/src/memory-import');
const root = '/home/operator/pool/tasks', slug = 'task', legacy = 'tasks';
const meta = {cwd:root + '/sub',project_slug:slug};
function setup(t, entries = [{root,slug,legacy}]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ee-check-'));
  const prev = process.env.EXPERIENCE_CONFIG_PATH;
  process.env.EXPERIENCE_CONFIG_PATH = path.join(dir,'config.json');
  fs.writeFileSync(process.env.EXPERIENCE_CONFIG_PATH,JSON.stringify({projectCheckouts:entries}));
  t.after(()=>{ if(prev===undefined) delete process.env.EXPERIENCE_CONFIG_PATH;
    else process.env.EXPERIENCE_CONFIG_PATH=prev; fs.rmSync(dir,{recursive:true,force:true}); });
}
function row(extra={}) {
  return {id:'test',payload:{scope_project_slug:legacy,json:JSON.stringify({
    scope:{project_slug:legacy,lang:'Python'},_projectSlug:legacy,irrelevantCount:3,...extra})}};
}
test('only pinned nested checkouts admit a consistent legacy point without changing storage', t=>{
  setup(t);
  const q = m=>JSON.stringify(scope.queryFilter(m,''));
  assert.match(q(meta),/"tasks"/);
  for (const cwd of [root+'-copy', root+'/../sibling','/else/tasks',null])
    assert.doesNotMatch(q({...meta,cwd}),/"tasks"/);
  assert.doesNotMatch(q({...meta,project_slug:'other'}),/"tasks"/);
  const p=row(), before=JSON.stringify(p);
  const apply=scope.createFilter(meta,root+'/foo.py');
  const [result]=apply([p],'experience-behavioral');
  assert.ok(scope.matchesProject(result,slug));
  assert.equal(JSON.parse(result.payload.json).irrelevantCount,3);
  assert.equal(JSON.stringify(p),before);
  for (const bad of [row({_projectSlug:'unrelated'}),row({scope:{project_slug:legacy,lang:'Go'}}),
    ...[slug,legacy].map(s=>row({scope:{project_slug:legacy,lang:'Python',project_exclude:[s]}}))])
    assert.deepEqual(apply([bad],'experience-behavioral'),[]);
  assert.deepEqual(scope.createFilter(meta,'',true,true)([p],'experience-behavioral'),[]);
});
test('a reviewed local path is eligibility only, never a learned hit', t=>{
  setup(t);
  const check=(cmd,m=meta)=>intercept.assessHintUsage({projectSlug:slug,scope:{project_slug:slug}},'Bash',{command:cmd},m);
  const ok=check('cat '+root+'/src/a.py');
  assert.equal(ok.actionProject,slug);
  assert.equal(ok.eligible,true);
  assert.equal(ok.touched,false);
  assert.equal(check('cat '+root+'/a.md').reason,'wrong_task');
  for(const cmd of ['cat '+root+'-other/a.py','cd ../sibling && cat '+root+'/a.py','ssh host cat '+root+'/a.py',
    'cat '+root+'/../sibling/a.py','cat /tmp/x '+root+'/src/a.py','git -C ../other status'])
    assert.ok(!check(cmd).eligible,cmd);
  assert.ok(!check('cat '+root+'/a.py',{...meta,project_slug:'elsewhere'}).eligible);
});
test('memory import checks a resolved root against Git',t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'eememory')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const checkout=path.join(dir,legacy);
  fs.mkdirSync(path.join(checkout,'.git'),{recursive:true});
  fs.writeFileSync(path.join(checkout,'.git/config'),'[remote "origin"]\n url = https://example.org/team/task.git\n');
  setup(t,[{root:checkout,slug,legacy}]);
  assert.equal(memory.dirSlugToProjectSlug(checkout.replace(/[^a-zA-Z0-9]/g,'-')),slug);
});

test('feedback history is not an automatic pardon, ambiguous labels stay separate',()=>{
  const {audit}=require('../../tools/exp-checkout-audit');
  const points=[[slug],[legacy],['foreign'],[slug,'foreign'],[null],[]].map(tags=>row({
    lastNoiseReason:'wrong_repo',noiseContextHistory:tags.map(project_slug=>({reason:'wrong_repo',project_slug}))
  }));
  points.push(row({_projectSlug:'other'}),row({lastNoiseReason:'wrong_task'}));
  const before=JSON.stringify(points);
  assert.deepEqual(audit(points,slug,legacy),{total:8,inconsistent:1,blocked:7,lastWrongRepo:6,
    sameOnly:2,otherOnly:1,mixed:1,unknown:2,otherReasons:0});
  assert.equal(JSON.stringify(points),before);
});

test('uncertain local actions neither surface nor train a negative across repeated PostToolUse',async t=>{
  setup(t);
  const session=require('../../.experience/src/session');
  const track={pending:{}};
  t.mock.method(session,'readSessionTrack',()=>track);
  t.mock.method(session,'writeSessionTrack',()=>{});
  t.mock.method(require('../../.experience/src/qdrant'),'updatePointPayload',()=>assert.fail('no feedback'));
  const surface={id:'sample',collection:'experience-behavioral',projectSlug:slug,scope:{project_slug:slug}};
  const input={command:'cd '+root+'; cat "$FILE" /tmp/result'};
  const gate=intercept.assessHintUsage(surface,'Bash',input,meta);
  assert.equal(gate.reason,'ambiguous_checkout');
  assert.ok(!gate.eligible && !gate.touched);
  const outside=intercept.assessHintUsage(surface,'Bash',{command:'cat /tmp/other/project/out'},meta);
  assert.equal(outside.reason,'wrong_repo');
  for(let i=0;i<8;i++) {
    const result=await intercept.reconcilePendingHints([surface],'Bash',input,meta);
    assert.equal(result.pending[0].count,0);
  }
});
