'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {build,generate}=require('./dataset.cjs');
const data=build(process.env.DOCS_ROOT || '../muonroi-docs');
test('fixed cohort and disjoint source documents',()=>{
  const docs=new Map(), refs=new Map();
  for(const c of data.chunks) {
    if(docs.has(c.file)) assert.equal(docs.get(c.file),c.split);
    docs.set(c.file,c.split);
    refs.set(c.id,c);
  }
  assert.equal(refs.size,data.chunks.length);
  assert.equal(new Set(data.queries.map(q=>q.id)).size,data.queries.length);
  assert.deepEqual(generate(data.chunks),data.queries);
  for(const s of ['train','validation','test']) {
    const qs=data.queries.filter(q=>q.split===s);
    assert.ok(qs.some(q=>q.kind==='synthetic_absent'));
    assert.ok(qs.some(q=>q.kind==='heading'));
    for(const q of qs){
      if(q.kind==='synthetic_absent') assert.equal(q.target,null);
      else assert.equal(refs.get(q.target).split,q.split);
    }
  }
  const manual=data.queries.filter(q=>q.kind==='manual');
  assert.equal(manual.length,24);
  assert.ok(manual.every(q=>q.split==='test'));
});
test('stale anchors invalidate a benchmark',()=>{
  const stale=data.queries.find(q=>q.kind==='manual').target;
  assert.throws(()=>generate(data.chunks.map(c=>c.id===stale?{...c,text:''}:c)),/anchor changed/);
});
