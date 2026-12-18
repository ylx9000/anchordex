#!/usr/bin/env node
// Standalone CLI tests. Use only disposable Vault, client and hook directories.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { spliceCodexMcpBlock } from '../scripts/install.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anchordex-regression-'));
const vault = path.join(root, 'vault');
const home = path.join(root, 'client');
const env = { ...process.env, HOME: home, USERPROFILE: home,
  MEMORY_VAULT_DIR: vault, MEMORY_VAULT_CACHE_DIR: path.join(root, 'cache'),
  MEMORY_VAULT_BACKUP_DIR: path.join(root, 'backups'), MEMORY_VAULT_STATE_DIR: path.join(root, 'state') };
delete env.CLAUDE_CONFIG_DIR;
delete env.MEMORY_VAULT_CACHE_FILE;
const opts = { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000, stdio: 'pipe' };
const cli = (...args) => execFileSync(process.execPath, ['scripts/cli.mjs', ...args], opts);
const search = query => JSON.parse(cli('search', query, '--json')).results;
const card = (title, body, exclude = '') => {
  const rel = '08-Mistakes/' + title + '.md';
  fs.writeFileSync(path.join(vault, rel), [
    '---', 'kind: mistake', 'title: ' + title, 'status: approved', 'tags: [' + title + ']',
    'applies_when: ' + title, 'not_when: ' + exclude, '---', '', body,
  ].join('\n'));
  return rel;
};

try {
  fs.mkdirSync(home);
  cli('index', '--init');
  const rel = card('CaseProbe', 'Use process.env.MyCaseKey');
  const file = path.join(vault, rel);
  const original = fs.readFileSync(file);
  cli('correct', rel, '--claim', 'before', '--actual', 'after', '--dry-run');
  assert.throws(() => cli('correct', rel, '--claim', 'before', '--actual', 'after', '--dryrun'));
  assert.throws(() => cli('correct', rel, '--supersede', rel));
  assert.deepEqual(fs.readFileSync(file), original);

  const lines = card('Lines', 'scripts/memory-verify.mjs:99999');
  const correction = ['correct', lines, '--claim', 'scripts/memory-verify.mjs:99999', '--actual'];
  assert.throws(() => cli(...correction, 'scripts/memory-verify.mjs:88888'));
  cli(...correction, 'scripts/memory-verify.mjs:1');
  assert.equal(JSON.parse(cli('verify', lines, '--strict', '--json')).checks, 1);
  for (const anchor of ['scripts/memory-verify.mjs:0', 'scripts/memory-verify.mjs:1-99999', '2 vault cards']) {
    const bad = card('Broken', anchor);
    assert.throws(() => cli('verify', bad, '--strict', '--json'), err =>
      err.status === 1 && JSON.parse(err.stdout).fail.length === 1);
  }
  card('杉木项目', 'Notes', '部署');
  for (const id of ['CardToken55', 'CardToken550', 'CardToken551']) card(id, 'Notes');
  cli('index', '--write');
  assert.deepEqual(search('CardToken55.').filter(x => x.autoRecall).map(x => x.title), ['CardToken55']);
  assert.ok(!search('请处理杉木项目部署').some(x => x.autoRecall));
  assert.match(search('MyCaseKey')[0].snippet, /MyCaseKey/);
  assert.match(search('Lines')[0].snippet, /memory-verify\.mjs:1$/);
  const mtime = fs.statSync(file).mtimeMs;
  fs.writeFileSync(file, original.toString().replace('MyCaseKey', 'MyNewName'));
  fs.utimesSync(file, new Date(), (mtime + 3) / 1000);
  assert.equal(search('MyNewName')[0].rel, rel);

  const group = '[mcp_servers.memory_vault]\ncommand = "node"\n';
  const tail = '[projects."/src/a=b"]\ntrust_level = "trusted"\n';
  const quoted = group.replace('memory_vault', '"memory_vault"');
  const next = spliceCodexMcpBlock(quoted + tail, group).text;
  assert.ok(next.endsWith(tail) && !next.includes('"memory_vault"'));
  assert.equal(spliceCodexMcpBlock(next, group).text, next);

  const bundle = path.join(root, 'skill');
  const install = ['install', '--target', 'skill', '--skill-dir', bundle];
  assert.throws(() => cli(...install, '--vault', path.join(bundle, 'notes')));
  assert.throws(() => cli(...install, '--dryrun'));
  assert.ok(!fs.existsSync(bundle));
  cli(...install);
  const keep = path.join(bundle, 'personal.md');
  fs.writeFileSync(keep, 'user notes');
  fs.appendFileSync(path.join(bundle, 'SKILL.md'), '\nLocal edit');
  cli(...install, '--uninstall');
  assert.equal(fs.readFileSync(keep, 'utf8'), 'user notes');
  assert.match(fs.readFileSync(path.join(bundle, 'SKILL.md'), 'utf8'), /Local edit/);
  assert.ok(!fs.existsSync(path.join(bundle, 'scripts', 'cli.mjs')));

  const post = promisify(execFile);
  const files = Array.from({ length: 8 }, (_, i) => path.join(vault, '08-Mistakes', 'edit-' + i + '.md'));
  await Promise.all(files.map(file => {
    fs.writeFileSync(file, '# Missing YAML');
    const data = JSON.stringify({ session_id: 'parallel', tool_input: { file_path: file } });
    const child = post(process.execPath, ['scripts/hook-post-tool.mjs'], opts);
    child.child.stdin.end(data);
    return child;
  }));
  const stop = () => JSON.parse(execFileSync(process.execPath, ['scripts/hook-stop.mjs'],
    { ...opts, input: JSON.stringify({ session_id: 'parallel' }) }));
  const blocked = stop();
  assert.equal(blocked.decision, 'block');
  for (const f of files) {
    assert.ok(blocked.reason.includes(path.basename(f)));
    fs.writeFileSync(f, original);
  }
  const catalog = path.join(vault, '00-System', 'INDEX-full.md');
  fs.unlinkSync(catalog);
  fs.mkdirSync(catalog);
  assert.equal(stop().decision, 'block');
  fs.rmdirSync(catalog);
  assert.deepEqual(stop(), {});
  assert.ok(fs.readFileSync(catalog, 'utf8').includes('../08-Mistakes/edit-0.md'));

  const large = 'Word '.repeat(80000);
  fs.writeFileSync(file, large);
  const request = { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'memory://card/' + rel } };
  const response = execFileSync(process.execPath, ['scripts/cli.mjs', 'mcp'],
    { ...opts, input: JSON.stringify(request) + '\n' });
  assert.equal(JSON.parse(response).result.contents[0].text, large);
  console.log('REGRESSIONS PASSED (anchors, retrieval, install, parallel hooks, retry, stdio EOF)');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
