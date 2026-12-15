#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { resolveCommand, main } = require('../bin/cli');

test('resolveCommand maps setup to packaged setup script', () => {
  const spec = resolveCommand('setup', ['--help'], 'linux');
  assert.equal(spec.cmd, 'bash');
  assert.equal(spec.args[1], '--help');
  assert.equal(spec.args[0], path.resolve(__dirname, '..', '.experience', 'setup.sh'));
});

test('resolveCommand maps init to the Node installer (no bash)', () => {
  const spec = resolveCommand('init', ['--yes']);
  assert.equal(spec.cmd, process.execPath);
  assert.equal(spec.args[0], path.resolve(__dirname, '..', 'bin', 'init.js'));
  assert.equal(spec.args[1], '--yes');
});

test('resolveCommand maps sync to the Node sync runner (no bash)', () => {
  const spec = resolveCommand('sync', ['--max', '50']);
  assert.equal(spec.cmd, process.execPath);
  assert.equal(spec.args[0], path.resolve(__dirname, '..', 'bin', 'sync.js'));
  assert.equal(spec.args[1], '--max');
  assert.equal(spec.args[2], '50');
});

test('resolveCommand maps thin client, sync-install, and server commands', () => {
  const thin = resolveCommand('setup-thin-client', ['--server', 'http://example'], 'darwin');
  assert.equal(thin.cmd, 'bash');
  assert.equal(thin.args[0], path.resolve(__dirname, '..', '.experience', 'setup-thin-client.sh'));

  const sync = resolveCommand('sync-install', ['--quiet']);
  assert.equal(sync.cmd, 'bash');
  assert.equal(sync.args[0], path.resolve(__dirname, '..', '.experience', 'sync-install.sh'));

  const server = resolveCommand('server');
  assert.equal(server.cmd, process.execPath);
  assert.equal(server.args[0], path.resolve(__dirname, '..', 'server.js'));
});

test('main prints help for empty command', () => {
  let output = '';
  const code = main([], {
    stdout: { write(chunk) { output += chunk; } },
    stderr: { write() {} },
  });
  assert.equal(code, 0);
  assert.match(output, /Experience Engine CLI/);
  assert.match(output, /\binit\b/);
  assert.match(output, /\bsync\b/);
  assert.match(output, /setup-thin-client/);
  assert.match(output, /sync-install/);
});

test('main rejects unknown commands', () => {
  let stderr = '';
  const code = main(['unknown'], {
    stdout: { write() {} },
    stderr: { write(chunk) { stderr += chunk; } },
  });
  assert.equal(code, 1);
  assert.match(stderr, /Unknown command: unknown/);
});

test('Windows setup aliases dispatch directly to Node and preserve argument boundaries', () => {
  const init = path.resolve(__dirname, '..', 'bin', 'init.js');
  const args = ['--server', 'https://example.invalid', '--org-patterns', 'two words,repo-*', '--yes'];
  for (const [cmd, flags, extra] of [
    ['setup', [], []], ['setup', ['--init'], []],
    ['setup', ['--thin-client'], ['--remote']], ['setup-thin-client', [], ['--remote']],
  ]) {
    const spec = resolveCommand(cmd, [...flags, ...args], 'win32');
    assert.equal(spec.cmd, process.execPath);
    assert.deepEqual(spec.args, [init, ...extra, ...args]);
  }
  assert.deepEqual(resolveCommand('setup', [], 'win32').args, [init]);
});
