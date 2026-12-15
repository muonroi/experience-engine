'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { promisify } = require('node:util');

test('npm setup + sync: incomplete home, preview, failed POST, retry and incremental sync', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ee npm test ')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  let root = path.resolve(__dirname, '..');
  if (process.argv[2]) {
    execFileSync('tar', ['-xzf', path.resolve(process.argv[2]), '-C', tmp]);
    root = path.join(tmp, 'package');
  }
  const cli = path.join(root, 'bin', 'experience-engine.js');
  const home = path.join(tmp, 'profile with spaces');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    PATH: path.dirname(process.execPath) };
  for (const k of Object.keys(env)) if (/^(EXP_|EXPERIENCE_|CODEX_HOME|CLAUDE_CONFIG_DIR)/.test(k)) delete env[k];
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args],
    { cwd: home, env, timeout: 20000, encoding: 'utf8' });
  const dir = path.join(home, '.experience');
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  let reject = true;
  const requests = [];
  const server = http.createServer(async (req,res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    res.setHeader('Content-Type','application/json');
    if (req.method === 'GET') return res.end('{"ok":true}');
    const body = JSON.parse(data);
    requests.push([req.url, (body.experiences || body.preDetectedExperiences || []).length]);
    if (reject) {
      res.statusCode = 503;
      return res.end('{"error":"fixture unavailable"}');
    }
    if (req.url === '/api/extract') return res.end('{"accepted":true,"async":true,"success":true}');
    res.end(JSON.stringify({results:body.experiences.map(({id}) => ({id,ok:true}))}));
  });
  await new Promise((resolve,rejectListen) => server.once('error',rejectListen).listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const setup = process.platform === 'win32' ? 'setup' : 'init';
  await run(setup, '--server', url, '--yes', '--agents', 'codex');
  const cfg = path.join(dir,'config.json');
  const original = fs.readFileSync(cfg,'utf8');
  const modules = ['context.js','memory-import.js'];
  for (const name of modules) fs.unlinkSync(path.join(dir,'src',name));
  const last = path.join(dir,'.last-sync.json');
  write(last,'previous');
  const bulk = path.join(dir,'.bulk-extract-marker.json');
  const memory = path.join(dir,'.memory-import-marker.json');
  const tool = file => ({message:{role:'assistant',content:[
    {type:'tool_use',name:'Edit',input:{file_path:file,old_string:'old',new_string:'new'}}
  ]}});
  const rows = [{message:{role:'assistant',content:'example '.repeat(720)}},tool('src/wrong.js'),
    {message:{role:'user',content:'Wrong file, fix the payment parser instead.'}},tool('src/parser.js')];
  write(path.join(home,'.claude','projects','project','example.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n'));
  write(path.join(home,'.codex','projects','project','memory','rule.md'),
    '---\nname: example\ntype: feedback\ndescription: test case\n---\nCheck the payment parser before editing.');
  const preview = await run('sync','--dry-run','--runtime','claude,codex');
  assert.match(preview.stdout,/1 detected/);
  assert.match(preview.stdout,/scanned=1/);
  assert.equal(requests.length,0);
  assert.ok(!fs.existsSync(bulk) && !fs.existsSync(memory));
  assert.equal(fs.readFileSync(last,'utf8'),'previous');
  await assert.rejects(run('sync'), e => e.code===1 && /Sync incomplete: 2/.test(e.stderr));
  assert.equal(fs.readFileSync(last,'utf8'),'previous');
  reject = false;
  const result = await run('sync');
  assert.match(result.stdout,/accepted for background extraction: 1/);
  assert.match(result.stdout,/Sync complete/);
  const expected = [['/api/extract',1],['/api/import-memory',1]];
  assert.deepEqual(requests,[...expected,...expected]);
  assert.equal(JSON.parse(fs.readFileSync(last,'utf8')).source,'sync');
  for (const file of [bulk,memory]) assert.equal(Object.keys(JSON.parse(fs.readFileSync(file,'utf8')).files).length,1);
  await run('sync');
  assert.equal(requests.length,4);
  assert.equal(fs.readFileSync(cfg,'utf8'),original);
  assert.ok(!fs.existsSync(path.join(root,'.experience','.bulk-extract-marker.json')) || !process.argv[2]);
  await run(setup,'--yes');
  for (const name of modules) assert.ok(fs.existsSync(path.join(dir,'src',name)));
  assert.equal(JSON.parse(fs.readFileSync(cfg,'utf8')).serverBaseUrl,url);
});
