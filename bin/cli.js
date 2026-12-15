#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

function packageRoot() {
  return path.resolve(__dirname, '..');
}

/** @param {NodeJS.WritableStream} [out] */
function usage(out = process.stdout) {
  out.write(`Experience Engine CLI

Usage:
  experience-engine init [args...]
  experience-engine sync [args...]
  experience-engine setup [args...]
  experience-engine setup-thin-client [args...]
  experience-engine sync-install [args...]
  experience-engine server [args...]
  experience-engine health [args...]
  experience-engine check-update
  experience-engine update [--force]
  experience-engine help

Commands:
  init                Cross-platform installer (no bash) — auto-detects a brain,
                      installs the thin client, and wires agent hooks. Start here.
  sync                Feed the brain from this machine's agent history (no bash):
                      extract sessions + import curated memory. Run periodically.
  setup               Use native init on Windows or the Bash setup wizard on Unix
  setup-thin-client   Install a remote thin client (native on Windows)
  sync-install        Sync packaged runtime files into ~/.experience
  server              Start the Experience Engine API server
  health              Run the installed ~/.experience health check
  clients             Show fleet status (--html FILE or --json)
  client              Manage this thin client (status, enable, disable, update, rollback)
  check-update        Compare installed version to the npm registry latest
  update              Update to the latest release (git → upgrade.sh; npm → npm
                      i -g @latest + refresh ~/.experience). --force re-runs even
                      when already current.
  help                Show this help
`);
}

function resolveCommand(command, args = [], platform = process.platform) {
  const root = packageRoot();
  // A Windows npm shim passes native paths. A WSL bash on PATH targets a
  // different home and cannot safely run the installer for this profile.
  if (platform === 'win32' && (command === 'setup' || command === 'setup-thin-client')) {
    const thin = command === 'setup-thin-client' || args[0] === '--thin-client';
    const forwarded = command === 'setup' && ['--init', '--thin-client'].includes(args[0])
      ? args.slice(1) : args;
    return { cmd: process.execPath, args: [
      path.join(root, 'bin', 'init.js'), ...(thin ? ['--remote'] : []), ...forwarded,
    ] };
  }
  switch (command) {
    case 'clients':
    case 'client':
      return { cmd: process.execPath, args: [path.join(root, 'bin/clients.js'), command, ...args] };
    case 'init':
      return { cmd: process.execPath, args: [path.join(root, 'bin', 'init.js'), ...args] };
    case 'sync':
      return { cmd: process.execPath, args: [path.join(root, 'bin', 'sync.js'), ...args] };
    case 'setup':
      return { cmd: 'bash', args: [path.join(root, '.experience', 'setup.sh'), ...args] };
    case 'setup-thin-client':
      return { cmd: 'bash', args: [path.join(root, '.experience', 'setup-thin-client.sh'), ...args] };
    case 'sync-install':
      return { cmd: 'bash', args: [path.join(root, '.experience', 'sync-install.sh'), ...args] };
    case 'server':
      return { cmd: process.execPath, args: [path.join(root, 'server.js'), ...args] };
    case 'health':
      return { cmd: 'bash', args: [path.join(root, '.experience', 'health-check.sh'), ...args] };
    case 'check-update':
    case 'update':
      // update.js reads the subcommand from argv[0] to pick check-only vs run.
      return { cmd: process.execPath, args: [path.join(root, 'bin', 'update.js'), command, ...args] };
    case 'help':
    case undefined:
      return null;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const [command, ...args] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    usage(io.stdout);
    return 0;
  }

  let spec;
  try {
    spec = resolveCommand(command, args);
  } catch (error) {
    io.stderr.write(`${error.message}\n\n`);
    usage(io.stderr);
    return 1;
  }

  const child = spawnSync(spec.cmd, spec.args, {
    stdio: 'inherit',
    env: process.env,
  });

  if (child.error) {
    io.stderr.write(`${child.error.message}\n`);
    return 1;
  }
  if (typeof child.status === 'number') return child.status;
  return 1;
}

module.exports = {
  main,
  resolveCommand,
  usage,
};
