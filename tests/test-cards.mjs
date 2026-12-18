#!/usr/bin/env node
// Card workflows through the real CLI, hooks and MCP, with no shared user state.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anchordex-cards-'));
const vault = path.join(root, 'vault');
const env = { ...process.env, HOME: root, USERPROFILE: root, MEMORY_VAULT_DIR: vault,
  MEMORY_VAULT_BACKUP_DIR: path.join(root, 'backups'), MEMORY_VAULT_CACHE_DIR: path.join(root, 'cache'),
  MEMORY_VAULT_STATE_DIR: path.join(root, 'state') };
delete env.MEMORY_VAULT_CACHE_FILE;
delete env.MEMORY_VAULT_PROJECT;
const opts = { cwd, env, timeout: 30000, encoding: 'utf8', windowsHide: true, stdio: 'pipe' };
const run = (...args) => execFileSync(process.execPath, ['scripts/cli.mjs', ...args], opts);
const cli = (...args) => JSON.parse(run(...args, '--json'));
const fails = (...args) => {
  const r = spawnSync(process.execPath, ['scripts/cli.mjs', ...args, '--json'], opts);
  assert.ok(r.status > 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).ok, false);
};
const rpc = (name, args, error = false) => {
  const input = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' }, { id: 2, method: 'tools/call', params: { name, arguments: args } }]
    .map(m => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n';
  const raw = execFileSync(process.execPath, ['scripts/cli.mjs', 'mcp'], { ...opts, input });
  const reply = raw.trim().split('\n').map(JSON.parse).find(r => r.id === 2).result;
  assert.equal(!!reply.isError, error, raw);
  return error ? reply.content[0].text : JSON.parse(reply.content[0].text);
};
const project = 'example/app';
const text = '这个项目统一使用 pnpm 安装依赖。';
const question = '上次这个项目用哪个包管理器来着？';
const hook = (prompt, id) => JSON.parse(execFileSync(process.execPath, ['scripts/hook-pre-invocation.mjs'], {
  ...opts, env: { ...env, MEMORY_VAULT_PROJECT: id }, input: JSON.stringify({ prompt, session_id: 'test' }),
}));

try {
  const preview = cli('remember', '记住，' + text, '--project', project, '--dry-run');
  assert.equal(preview.action, 'preview');
  assert.equal(preview.card.kind, 'project');
  assert.ok(preview.card.tags.includes('pnpm'));
  assert.equal(fs.existsSync(vault), false);
  fails('remember', text);
  fails('remember', 'Only a guess', '--approve');
  fails('remember', '  ');
  fails('remember', 'x', '--dryrun');
  fails('remember', 'x', '--project', '../other');
  fails('remember', 'scripts/memory-verify.mjs:99999');
  assert.equal(fs.existsSync(path.join(vault, '00-System', 'INDEX.md')), false);

  const draft = rpc('memory_remember', { text, project });
  assert.equal(draft.rel, preview.card.rel);
  assert.equal(draft.card.status, 'draft');
  assert.equal(cli('read', '--project', project, '--query', question).action, 'choose');
  assert.deepEqual(hook(question, project), {});
  const approved = cli('remember', text, '--project', project, '--approve');
  assert.equal(approved.action, 'approved');
  assert.equal(approved.rel, draft.rel);
  const file = path.join(vault, approved.rel);
  const original = fs.readFileSync(file, 'utf8');
  assert.ok(!original.includes('verified_at:'));
  assert.match(original, /status: approved/);
  assert.equal(rpc('memory_remember', { text, project, approve: true }).action, 'duplicate');
  assert.equal(rpc('memory_read', { query: question, project }).content, text);
  assert.equal(cli('read', '--query', question, '--project', project).level, 1);
  assert.equal(cli('search', question, '--project', project).fromCache, true);
  assert.equal(cli('search', question, '--project', 'example/other').totalMatches, 0);
  assert.equal(cli('search', question).totalMatches, 0);
  fails('read', approved.rel, '--project', 'other');
  assert.deepEqual(hook(question, 'other'), {});
  assert.match(hook(question, project).hookSpecificOutput.additionalContext, /pnpm/);
  const conflict = '这个项目改用 yarn。';
  const review = cli('remember', conflict, '--project', project, '--approve');
  assert.equal(review.action, 'review');
  assert.equal(review.candidates[0].current, text);
  assert.equal(fs.existsSync(path.join(vault, review.card.rel)), false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(cli('remember', conflict, '--project', project, '--approve', '--allow-similar').action, 'created');
  assert.equal(cli('read', '--query', question, '--project', project).candidates[0].reason, 'multiple_rules');
  assert.deepEqual(hook('本项目默认用哪个包管理器', project), {});
  assert.equal(cli('remember', text, '--project', 'example/other').action, 'created');

  const pref = '我偏好代码注释使用中文';
  const before = cli('remember', pref);
  const after = cli('remember', pref, '--approve', '--applies-when', '撰写代码注释时');
  assert.equal(after.rel, before.rel);
  assert.equal(cli('read', after.rel).meta.applies_when, '撰写代码注释时');
  assert.equal(cli('read', '--query', '之前我喜欢怎么写代码注释来着').content, pref);
  const concurrent = await Promise.all(Array.from({ length: 4 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['scripts/cli.mjs', 'remember', 'Use SingleCapture42 for all builds', '--json'], opts);
    return JSON.parse(stdout);
  }));
  assert.equal(new Set(concurrent.map(r => r.rel)).size, 1);
  assert.deepEqual(concurrent.map(r => r.action).sort(), ['created', 'duplicate', 'duplicate', 'duplicate']);

  const rel = '08-Mistakes/example-bom-encoding-trap.md';
  const example = fs.readFileSync(path.join(cwd, 'templates/vault', rel), 'utf8');
  fs.writeFileSync(path.join(vault, rel), example);
  for (const cached of [false, true]) {
    if (cached) run('index', '--write');
    const vague = cli('search', '之前那个中文脚本乱码怎么解决的');
    assert.equal(vague.fromCache, cached);
    assert.equal(vague.results[0].rel, rel);
    assert.ok(!vague.results.some(r => r.rel === after.rel));
    assert.equal(vague.results[0].reason, 'version_needed');
    assert.equal(vague.results[0].autoRecall, false);
    assert.equal(cli('read', '--query', 'ps1 中文乱码').action, 'choose');
    assert.match(cli('read', '--query', 'PowerShell 5.1 中文乱码').content, /Save .*BOM/);
    for (const query of ['PowerShell 7 中文乱码', 'PowerShell 7.4 BOM encoding', 'PowerShell 6.0 ps1 BOM']) {
      assert.equal(cli('search', query).results.find(r => r.rel === rel).decision, 'excluded');
      assert.equal(cli('read', '--query', query).content, undefined);
    }
  }
  for (const query of ['PowerShell 5.1', 'PowerShell 5.1 写个重命名脚本', '我想用 PowerShell 5.1 备份数据库',
    'PowerShell 5.1 pure ASCII BOM', 'PowerShell 5.1 纯 ASCII 脚本']) {
    assert.ok(!cli('search', query).results.some(r => r.autoRecall), query);
  }
  assert.equal(cli('read', rel, '--level', '0').content, undefined);
  const short = cli('read', rel, '--level', '1');
  assert.equal(short.source, 'Fix');
  assert.ok(short.content.length < example.length / 2);
  assert.match(cli('read', rel, '--level', '2').content, /Root Cause/);
  assert.equal(rpc('memory_read', { rel }).content, example);
  assert.equal(cli('read', rel, '--max-chars', '15').content, example.slice(0, 15));
  assert.equal(cli('read', rel, '--max-chars', '15').truncated, true);
  fails('read', rel, '--level', '4');
  fails('read', rel, '--query', 'abc');
  rpc('memory_read', { rel, level: 0.5 }, true);
  rpc('memory_read', { rel, max_chars: '100' }, true);
  rpc('memory_remember', { text, overwrite: true }, true);
  run('correct', rel, '--claim', 'old instruction', '--actual', '🌍 最新结论');
  assert.equal(cli('read', rel, '--level', '1', '--max-chars', '1').content, '🌍');
  assert.equal(cli('read', rel, '--level', '2').content, '🌍 最新结论');
  assert.match(cli('read', rel).content, /old instruction/);
  assert.match(hook('PowerShell 5.1 BOM encoding', project).hookSpecificOutput.additionalContext, /Latest correction: 🌍 最新结论/);
  run('correct', rel, '--supersede', after.rel);
  const retired = cli('read', rel, '--level', '1');
  assert.equal(retired.content, undefined);
  assert.equal(retired.meta.superseded_by, after.rel);
  console.log('CARDS PASSED (capture, promotion, concurrency, conflict review, projects, Chinese queries, read levels, CLI + MCP)');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
