'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFilter } = require('../../.experience/src/project-scope');
const { formatPoints } = require('../../.experience/src/format');

function pass({query='window render',project='alpha',flat='alpha',strict=false,passive=false,
  lang='TypeScript',groups=[['window','scroll'],['render','layout']],extra={}}={}) {
  const data={nodeKind:'project-guide',solution:'Check whether the window can render.',trigger:'window render',
    confidence:0.7,createdFrom:'seed-memory-import',scope:{project_slug:'alpha',lang:'TypeScript',topicGroups:groups},...extra};
  const p={id:'12345678',score:0.86,payload:{json:JSON.stringify(data),scope_project_slug:flat},_collection:'experience-selfqa'};
  const filter=createFilter({lang,project_slug:project},'',!passive,strict,strict||passive?null:query,query);
  return formatPoints(filter([p],p._collection),{skipSearchScoreGate:!passive}).length;
}
test('guides require corroborated project and topic evidence in all modes',()=>{
  for(const mode of [{},{passive:true},{strict:true}]){
    assert.equal(pass(mode),1);
    assert.equal(pass({...mode,query:'Scroll layout'}),1);
    for(const bad of [{project:'beta'},{project:null},{project:'all'},{flat:'beta'},{extra:{_projectSlug:'beta'}},
      {query:'window window'},{query:'windows rendering'},{groups:[]},{groups:[null,null]},
      {extra:{superseded:true}},{extra:{irrelevantCount:3}}])
      assert.equal(pass({...mode,...bad}),0,JSON.stringify({mode,bad}));
  }
  assert.equal(pass({passive:true,lang:'Python'}),0);
});
