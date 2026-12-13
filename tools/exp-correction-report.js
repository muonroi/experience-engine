#!/usr/bin/env node
'use strict';

// Offline labeled replay. Uses local file scope, not embeddings or online
// feedback. No tool is executed, no transcript or lesson text is printed.
const fs = require('node:fs');
const readline = require('node:readline');
const lessons = require('../.experience/src/correction-lessons');
const { compare } = require('../.experience/src/project-shadow');

function assess(root,items,example) {
  const { tool,input,expected } = example;
  if (!['Edit','Write','Bash'].includes(tool)||!input||typeof input!=='object'||
      !(expected===null || (typeof expected==='string'&&/^tests\/[\w./-]+\.test\.js:\d+$/.test(expected)))) {
    throw Error('Invalid label');
  }
  const target=lessons.targetOf(root,tool,input);
  const pool=items.filter(l=>l.source===target);
  const key=l=>l?l.suite+':'+l.line:null;
  const live=lessons.select(root,pool,input);
  const label=key(live);
  const eligible=expected!==null&&pool.length>=2;
  let rank=null;
  if(eligible){
    const query=[input.old_string,input.new_string,input.content,input.command].filter(x=>typeof x==='string').join(' ').slice(0,4096);
    const choices=pool.map(item=>{
      const description=lessons.label(root,item);
      return {cosine:0,effective:0,above:true,trigger:item.source+' '+description,
        solution:lessons.render(item,'offline',description),validated:0};
    });
    const order=compare(query,choices);
    rank=Object.fromEntries(['base','qk','qkv'].map(k=>[k,Number(key(pool[order[k]])===expected)]));
  }
  return {positive:expected!==null,hit:label===expected,shown:!!live,rank};
}
async function main(){
  const root=fs.realpathSync(process.cwd());
  const items=lessons.audit(root,process.env.CODEX_THREAD_ID||process.env.CODEX_SESSION_ID).lessons;
  const counts={positive:0,correct:0,negative:0,falseAlarm:0,wrongHint:0,miss:0,multi:0,base:0,qk:0,qkv:0};
  for await(const line of readline.createInterface({input:process.stdin,crlfDelay:Infinity})){
    if(!line.trim())continue;
    if(line.length>65536)throw Error();
    const r=assess(root,items,JSON.parse(line));
    if(r.positive){
      counts.positive++; if(r.hit)counts.correct++;else if(r.shown)counts.wrongHint++;else counts.miss++;
    }else{counts.negative++;if(r.shown)counts.falseAlarm++;}
    if(r.rank){counts.multi++;for(const k of ['base','qk','qkv'])counts[k]+=r.rank[k];}
  }
  if(!counts.positive&&!counts.negative)throw Error();
  console.log(JSON.stringify(counts));
}
module.exports={assess};
if(require.main===module)main().catch(()=>{console.error('Expected a verified binding and labeled JSONL on stdin.');process.exitCode=1;});
