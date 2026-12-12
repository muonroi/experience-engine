'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { actionText, claimReminder } = require('../.experience/src/pretool-risk');

test('ignore references and the recall helper, keeping the actionable segment', () => {
  for (const cmd of [
    'node ~/.experience/exp-recall.js "deploy"', 'node "/Users/me/.experience/exp-recall.js" --session a auth',
    'git add docs/deploy.md', 'git commit -m "document deploy"', 'node --test test/deploy.test.js',
    'cd repo && rg deploy docs', 'ssh host "cat docs/deploy.md"', 'git diff -- docs/auth.js | head',
    'sed -n "1,10p" tests/deploy.test.js',
  ]) assert.equal(actionText(cmd), '', cmd);
  for (const cmd of [
    'npm run deploy', 'ssh host "npm run deploy"', 'cat x | deploy', 'echo "$(deploy)"',
    'node ~/.experience/exp-recall.js deploy && npm run deploy', 'node --test x\nnpm run deploy',
    'rg foo && deploy', 'git log | sh -c deploy', 'find . -exec deploy {} +',
    'node build.js --deploy', 'git push host deploy', 'echo x & deploy',
    'cd deploy && ./apply', 'ssh host "cat x && deploy"', 'bash <<\'EOF\'\ndeploy\nEOF',
    "cat <<'DATA'\nnotes\nDATA\ndeploy", 'cat <<EOT\n$(deploy)\nEOT',
  ]) assert.match(actionText(cmd), /deploy/, cmd);
  assert.equal(actionText('rg auth docs && npm run deploy'), 'npm run deploy');
  assert.doesNotMatch(actionText("cat >> notes.md <<'DATA'\nnpm run deploy\nDATA\ngit status"), /deploy/);
});

test('a fixed, private five-minute cooldown only for the same session, tool, cwd and action', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-cooldown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const args = { dir, session: 'secret-session', cwd: '/a', tool: 'Bash', topic: 'deploy', action: 'npm run deploy -- staging' };
  const claim = extra => claimReminder({ ...args, ...extra });
  assert.equal(claim({}), true);
  assert.equal(claim({}), false);
  for (const extra of [{ action: 'npm run deploy -- production' }, { cwd: '/b' }, { session: 'other' },
    { topic: 'auth' }, { tool: 'shell' }, { session: '' }, { session: '' },
    { action: 'rm -rf build' }, { action: 'rm -rf build' }]) assert.equal(claim(extra), true);
  for (const name of fs.readdirSync(dir)) {
    assert.match(name, /^[a-f0-9]{64}$/);
    const file = path.join(dir, name);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    const before = new Date(Date.now() - 301000);
    fs.utimesSync(file, before, before);
  }
  assert.equal(claim({}), true);
  assert.equal(claim({}), false);
  assert.equal(claim({ dir: path.join(dir, fs.readdirSync(dir)[0], 'not-a-dir') }), true);
});
