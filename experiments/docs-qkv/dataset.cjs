'use strict';
// A case points to a source chunk, never to a rank in a search result.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const hash = x => require('node:crypto').createHash('sha256').update(x).digest('hex');
const review = {
  '09-experience-engine/how-it-works': [
    [4,'git log','Vì sao chạy git log thì hook của Experience Engine lại im lặng?'],
    [7,'fail-open','What happens if the last LLM relevance check for a hook fails?'],
    [8,'detached','Sau mỗi lệnh, ai tự chấm việc agent có làm theo gợi ý mà không cần agent báo lại?']],
  '09-experience-engine/configuration': [
    [2,'serverBaseUrl','Máy Mac chỉ kết nối brain từ xa thì cấu hình tối thiểu cần hai trường gì?'],
    [11,'scope filters','How can I restrict where a learned hook fires by project and programming language?'],
    [13,'lang_exclude','Báo wrong_language làm thay đổi trường nào trong phạm vi của bài học?']],
  '09-experience-engine/memory-adapters': [
    [7,'[feedback]','Cần thêm ký hiệu nào vào nhãn bullet để bộ nhập memory đưa quy tắc sang tầng T1?'],
    [8,'Foo #2','What keeps two memory bullets with identical labels from overwriting each other?'],
    [10,'6,000','Vì sao bản ghi project quá dài thiếu phần giải thích lại bị bỏ qua khi nhập memory?']],
  '09-experience-engine/observability': [
    [2,'--json','How do I run the Experience Engine diagnostic checks with machine-readable output?'],
    [8,'exp-portable-backup','Chuyển kho kinh nghiệm sang VPS mới bằng cách xuất dữ liệu ra JSON thế nào?'],
    [10,'activity.jsonl','Where does the brain append recall and feedback records one per line?']],
  '07-cli/quickstart': [
    [5,'build:binary','Lệnh Bun nào đóng gói Muonroi CLI thành một file thực thi?'],
    [10,'written to disk','Which Muonroi CLI flag supplies a one-off key for CI without persisting it?'],
    [11,'stdout','Tôi muốn gửi một prompt bằng CLI và chỉ đọc kết quả qua stdout, chạy ra sao?']],
  '04-operations/storyflow-runtime-upgrade': [
    [1,'transitive','How should NuGet dependency audit findings be handled before a StoryFlow runtime upgrade?'],
    [2,'read-only','Khi chạy bản canary StoryFlow nên mount bộ khóa Data Protection theo chế độ nào?']],
  '05-reference/storyflow-health-endpoints': [
    [0,'readiness','Which StoryFlow health check distinguishes dependency readiness from a live process?'],
    [2,'capacity-v1','Để phân biệt lượt đọc kiểm tra hạ tầng với độc giả StoryFlow phải gửi header nào?']],
  '03-guides/integration/cache-guide': [
    [0,'distributed','Hai tầng L1 và L2 của bộ nhớ đệm Muonroi lưu ở đâu?'],
    [3,'IDistributedCache','Which two .NET cache interfaces does registration add automatically?'],
    [6,'GetOrSetAsync','Dùng phương thức cache nào để chạy factory khi thiếu key và chỉ định TTL?']],
  '03-guides/integration/grpc-guide': [
    [0,'named clients','Where should I register the gRPC server and named clients in a Muonroi app?'],
    [4,'ForwardTenantId','Muốn truyền mã tenant qua gRPC thì bật tùy chọn nào và header có tên gì?']]
};
const missing = [
  'Redis vector search HNSW tuning','OAuth device flow for a smart TV','Raspberry Pi GPIO pin map',
  'Unity animation rig','Oracle RAC failover','Couchbase conflict resolver','Kafka MirrorMaker 2',
  'DynamoDB global tables','Cassandra compaction strategy','SwiftUI gesture recognizer',
  'ArgoCD ApplicationSet','Istio ambient mesh','Snowflake warehouse billing','Airflow DAG scheduler',
  'Kubernetes Karpenter autoscaling','Zigbee binding table','Metal shader profiler','CoreML quantization',
  'Flutter SliverAppBar','WebRTC TURN relay'
];

function generate(chunks) {
  const byFile = new Map(), seen = new Set(), queries = [];
  for (const c of chunks) {
    if (!byFile.has(c.file)) byFile.set(c.file, []);
    byFile.get(c.file).push(c);
  }
  function add(question, split, kind, c) {
    const id = hash(question.toLowerCase().replace(/\W+/gu,' ')).slice(0,20);
    if (seen.has(id)) return false;
    seen.add(id);
    queries.push({id,question,split,kind,target:c?.id ?? null});
    return true;
  }
  for (const [file, rows] of Object.entries(review)) {
    for (const [idx,anchor,q] of rows) {
      const c = byFile.get(file)?.[idx];
      if (!c?.text.includes(anchor)) throw Error('Review anchor changed in '+file+' #'+idx);
      if (!add(q,'test','manual',c)) throw Error('Duplicate review question');
    }
  }
  for (const [file, group] of byFile) {
    if (review[file]) continue;
    const topic = file.split('/').at(-1).replace(/-/g,' ');
    let n=0;
    for (const c of group) {
      // CRLF headings may occur inside an 800-character production chunk.
      const entries = [...c.text.matchAll(/^#{2,3}[ \t]+(.{4,88})$/gm)];
      for (const m of entries) {
        const title = m[1].replace(/[`*_]/g,'').replace(/^\d+[.)]\s*/,'').trim();
        const body = c.text.slice(m.index+m[0].length).split(/^#{1,3} /m)[0].trim();
        if (body.length<145 || title.length<11 || !/[a-z]{3}/i.test(title) || /[<>{}=]|https?:|@/.test(title)) continue;
        const prompts = ['How does '+topic+' handle '+title+'?', 'Trong '+topic+', mục '+title+' hướng dẫn gì?', 'Where can I find guidance on '+title+' for '+topic+'?'];
        if (add(prompts[n], c.split,'heading',c)) n++;
        if (n===3) break;
      }
      if (n===3) break;
    }
  }
  const corpus = chunks.map(c=>c.text.toLowerCase()).join('\n');
  for (const [i,name] of missing.entries()) {
    if (corpus.includes(name.toLowerCase())) throw Error('Review missing topic '+i);
    const split = i<12?'train':i<16?'validation':'test';
    for (const q of ['How do I configure '+name+' in Muonroi?', 'Lỗi '+name+' có hướng dẫn khắc phục nào trong bộ tài liệu này?', 'What is the recommended production setup for '+name+'?'])
      add(q,split,'synthetic_absent',null);
  }
  return queries;
}
function build(root) {
  const git = (...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'});
  if (git('status','--porcelain','--','docs','mcp/ingest')) throw Error('Use a clean docs and crawler snapshot');
  const {splitIntoChunks}=require(path.resolve(root,'mcp/ingest/crawl.js'));
  const files=git('ls-files','-z','docs').split('\0').filter(x=>x.endsWith('.md'));
  const chunks=[];
  for(const rel of files) {
    const file=rel.slice(5,-3);
    const text=fs.readFileSync(path.join(root,rel),'utf8');
    const digest=hash(text);
    const bucket=parseInt(hash(file).slice(0,8),16)%10;
    const split=review[file] || bucket===9?'test':bucket>=7?'validation':'train';
    splitIntoChunks(text).forEach(({text},index)=>chunks.push({id:digest+':'+index,file,index,split,text}));
  }
  if(new Set(chunks.map(c=>c.id)).size!==chunks.length) throw Error('Duplicate files across corpus');
  const queries=generate(chunks);
  return {revision:git('rev-parse','HEAD').trim(),chunks,queries};
}
if(require.main===module) {
  const data=build(process.argv[2]);
  const counts={};
  for(const q of data.queries) {
    const key=q.split+'_'+q.kind;
    counts[key]=(counts[key]||0)+1;
  }
  console.log({revision:data.revision,chunks:data.chunks.length,questions:data.queries.length,counts});
  if(data.queries.length<300||data.queries.length>500) throw Error('Check dataset size');
  fs.writeFileSync(process.argv[3],JSON.stringify(data),{mode:0o600});
}
module.exports={build,generate};
