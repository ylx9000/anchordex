#!/usr/bin/env node
// Smoke-test the actual npm payload, including bin links and vault template files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anchordex-package-'));
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run via npm run test:package');
const vault = path.join(root, 'custom-vault');
const env = { ...process.env, HOME: root, USERPROFILE: root, MEMORY_VAULT_CACHE_DIR: path.join(root, 'cache') };
delete env.MEMORY_VAULT_DIR;
delete env.MEMORY_VAULT_CACHE_FILE;
const opts = { cwd, env, encoding: 'utf8', timeout: 60000, windowsHide: true };
try {
  const pack = execFileSync(process.execPath, [npm, 'pack', '--json', '--ignore-scripts', '--offline', '--pack-destination', root], opts);
  const [pkg] = JSON.parse(pack);
  assert.ok(pkg.files.some(f => f.path === 'templates/vault/gitignore.template'));
  execFileSync(process.execPath, [npm, 'install', '--prefix', root, '--offline', '--ignore-scripts',
    '--no-audit', '--no-fund', '--no-package-lock', path.join(root, pkg.filename)], { ...opts, cwd: root });
  const cli = path.join(root, 'node_modules', 'anchordex', 'scripts', 'cli.mjs');
  const installed = { ...opts, cwd: root };
  const bin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'anchordex.cmd' : 'anchordex');
  assert.ok(fs.existsSync(bin));
  if (process.platform !== 'win32') assert.equal(execFileSync(bin, ['--version'], installed).trim(), pkg.version);
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], installed);
  run('install', '--target', 'cursor', '--vault', vault);
  run('install', '--target', 'cursor');
  assert.ok(fs.existsSync(path.join(vault, '.gitignore')));
  const hit = JSON.parse(run('search', 'PowerShell 5.1 ps1 BOM encoding', '--json')).results[0];
  assert.equal(hit.rel, '08-Mistakes/example-bom-encoding-trap.md');
  const capture = JSON.parse(run('remember', 'Use pnpm for dependencies', '--project', 'demo/repo', '--approve', '--json'));
  assert.equal(capture.action, 'created');
  assert.equal(JSON.parse(run('read', '--project', 'demo/repo', '--query', '这个项目用哪个包管理器？', '--json')).content,
    'Use pnpm for dependencies');
  const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'pack-test', version: '1' },
  } };
  const reply = execFileSync(process.execPath, [cli, 'mcp'], { ...installed, input: JSON.stringify(request) + '\n' });
  assert.equal(JSON.parse(reply).result.serverInfo.version, pkg.version);
  console.log('PACKAGE PASSED', pkg.filename);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
