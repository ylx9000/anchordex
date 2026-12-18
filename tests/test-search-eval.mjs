#!/usr/bin/env node
// test-search-eval.mjs — Isolated precision, abstention, boundary, and cache-invalidation benchmark (>= 24 cases)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-eval-'));
const VAULT = path.join(TMP, 'vault');
const CACHE_DIR = path.join(TMP, 'cache');

delete process.env.MEMORY_VAULT_CACHE_FILE;
process.env.MEMORY_VAULT_DIR = VAULT;
process.env.MEMORY_VAULT_CACHE_DIR = CACHE_DIR;

const FIXTURES = [
  {
    rel: '08-Mistakes/powershell-bom-trap.md',
    content: `---
kind: mistake
title: PowerShell 5.1 fails on UTF-8 .ps1 scripts without BOM
tags: [powershell, ps1, bom, utf8, encoding, 乱码]
status: approved
created: 2026-11-01
updated: 2026-11-20
applies_when: Running .ps1 scripts in Windows PowerShell 5.1 with Missing closing '}' or mojibake
not_when: Pure PowerShell 7 Core scripts on Linux or macOS without Desktop engine
---
Always save .ps1 files with UTF-8 with BOM (EF BB BF).`,
  },
  {
    rel: '07-Tools/git-lfs-checkout-quirk.md',
    content: `---
kind: tool
title: Git LFS pointer files appear instead of binaries after shallow clone
tags: [git-lfs, clone, pointer, smudge, binary]
status: approved
created: 2026-11-10
updated: 2026-11-22
applies_when: Cloned repo shows 130-byte Git LFS version pointer files instead of assets
---
Run \`git lfs pull\` after configuring credentials.`,
  },
  {
    rel: '08-Mistakes/sqlite-wal-lock-busy.md',
    content: `---
kind: mistake
title: SQLite SQLITE_BUSY under concurrent Node worker writes
tags: [sqlite, sqlite_busy, wal, busy_timeout, concurrency]
status: approved
created: 2026-11-12
updated: 2026-11-25
applies_when: Node workers hit SQLITE_BUSY database is locked errors during parallel writes
not_when: Single-connection read-only in-memory SQLite databases
---
Enable PRAGMA journal_mode=WAL and PRAGMA busy_timeout=5000.`,
  },
  {
    rel: '07-Tools/memory-vault-guide.md',
    content: `---
kind: tool
title: Memory Vault 跨端共享与 applies_when 校验指南
tags: [memory-vault, 记忆卡, applies_when, memory_write, memory-verify]
status: approved
created: 2026-11-15
updated: 2026-11-26
applies_when: 在 Claude Code、Codex 或 Antigravity 中写入记忆卡或排查索引问题时
---
Use memory_write with applies_when and run memory-verify.`,
  },
  {
    rel: '10-Env/macos-tmpdir-symlink.md',
    content: `---
kind: env
title: macOS /var/folders tmpdir symlink breaks naive import.meta.url equality
tags: [macos, symlink, realpath, tmpdir, realpathSync]
status: approved
created: 2026-11-16
updated: 2026-11-24
applies_when: Comparing process.argv[1] against import.meta.url on macOS under /var/folders
---
Use fs.realpathSync on both paths before comparison.`,
  },
  {
    rel: '08-Mistakes/node-stream-backpressure.md',
    content: `---
kind: mistake
title: Node.js Readable stream backpressure memory growth with naive data listeners
tags: [node, stream, backpressure, pipeline, memory-leak]
status: approved
created: 2026-11-17
updated: 2026-11-24
applies_when: Piping large HTTP payloads or files in Node.js Readable/Writable streams
not_when: Browser Web Streams API ReadableStream or Deno TransformStream
---
Use stream.pipeline instead of raw on('data') listeners.`,
  },
  {
    rel: '07-Tools/docker-buildx-cache-mount.md',
    content: `---
kind: tool
title: Docker BuildKit --mount=type=cache permission mismatch under rootless daemon
tags: [docker, buildx, buildkit, cache-mount, rootless]
status: approved
created: 2026-11-18
updated: 2026-11-25
applies_when: BuildKit cache mounts fail with EACCES under rootless Docker
---
Specify explicit uid/gid on --mount=type=cache targets.`,
  },
  {
    rel: '03-Knowledge/codex-sandbox-network-rules.md',
    content: `---
kind: knowledge
title: Codex CLI 沙箱环境配置与 TOML mcp_servers 注册格式
tags:
  - codex
  - toml
  - mcp_servers
  - 沙箱
status: approved
created: 2026-11-19
updated: 2026-11-26
applies_when: 配置 Codex CLI config.toml 的 mcp_servers 或排查沙箱环境变量缺失时
---
Keep [mcp_servers.memory_vault] and .env tables paired cleanly.`,
  },
  {
    rel: '07-Tools/old-deprecated-tool.md',
    content: `---
kind: tool
title: Legacy Git LFS workaround (superseded)
tags: [git-lfs, pointer]
status: superseded
superseded_by: 07-Tools/git-lfs-checkout-quirk.md
created: 2026-10-01
updated: 2026-10-15
applies_when: Legacy workaround
---
Old workaround.`,
  },
  {
    rel: '08-Mistakes/unscoped-missing-applies.md',
    content: `---
kind: mistake
title: Unscoped Card Without Applicability Field (unscoped_probe_9134)
tags: [unscoped_probe_9134, scope-test]
status: approved
created: 2026-11-20
updated: 2026-11-26
---
Exact keywords unscoped_probe_9134 here, but missing applies_when must block autoRecall.`,
  },
];

try {
  for (const f of FIXTURES) {
    const abs = path.join(VAULT, f.rel.replace(/\//g, path.sep));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.content, 'utf8');
  }
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-index.mjs'), '--write'], {
    env: process.env,
    stdio: 'ignore',
    windowsHide: true,
  });

  const { searchVaultCards } = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'memory-search.mjs')).href);

  // 10 diverse EN/CJK positive cases
  const positives = [
    { query: 'PowerShell 5.1 ps1 BOM encoding error Missing closing', expect: '08-Mistakes/powershell-bom-trap.md' },
    { query: 'Git LFS pointer files instead of binary after clone', expect: '07-Tools/git-lfs-checkout-quirk.md', forbid: '07-Tools/old-deprecated-tool.md' },
    { query: 'SQLite SQLITE_BUSY concurrent Node writes WAL', expect: '08-Mistakes/sqlite-wal-lock-busy.md' },
    { query: '请你排查记忆卡 applies_when 怎么写', expect: '07-Tools/memory-vault-guide.md' },
    { query: 'macOS tmpdir symlink /var/folders realpathSync import.meta.url', expect: '10-Env/macos-tmpdir-symlink.md' },
    { query: 'Node stream backpressure HTTP pipeline memory leak', expect: '08-Mistakes/node-stream-backpressure.md' },
    { query: 'Docker BuildKit cache-mount EACCES rootless buildx', expect: '07-Tools/docker-buildx-cache-mount.md' },
    { query: 'Codex CLI config.toml mcp_servers 注册沙箱配置怎么排查', expect: '03-Knowledge/codex-sandbox-network-rules.md' },
    { query: '如何通过 memory-verify 校验记忆卡的 applies_when 字段', expect: '07-Tools/memory-vault-guide.md' },
    { query: 'shallow clone 后二进制资源变成 Git LFS 130 字节指针怎么修', expect: '07-Tools/git-lfs-checkout-quirk.md', forbid: '07-Tools/old-deprecated-tool.md' },
  ];

  // 14 normal + high-ambiguity trap negative cases
  const negatives = [
    'Write a quicksort implementation in Rust and analyze complexity',
    'Explain TCP three-way handshake vs QUIC',
    'Write a PowerShell script to batch rename jpg files',
    'How to center a div with CSS flex when layout fails',
    'Python script to parse UTF-8 CSV files',
    'Configure nginx reverse proxy with TLS termination',
    'Vue 3 computed vs watch reactivity difference',
    'Write a short poem about spring rain',
    'Git rebase interactive squash commits message',
    'Node.js Express middleware error handler pattern',
    'Docker compose postgres healthcheck interval',
    'macOS Homebrew brew install cmake version',
    '在浏览器前端写一个文件上传进度条 UI 组件',
    'SQLite vs PostgreSQL JSONB query benchmark comparison',
  ];

  let tp = 0, fp = 0;
  for (const p of positives) {
    const res = searchVaultCards({ query: p.query, limit: 5 });
    const top3 = res.results.slice(0, 3);
    assert.ok(top3.some((r) => r.rel === p.expect && r.autoRecall === true), `Expected autoRecall hit for "${p.query}", got ${JSON.stringify(top3)}`);
    if (p.forbid) assert.ok(!res.results.some((r) => r.rel === p.forbid), `Retired card leaked: ${p.forbid}`);
    tp++;
  }

  for (const q of negatives) {
    const res = searchVaultCards({ query: q, limit: 3 });
    const injected = res.results.filter((r) => r.autoRecall === true);
    if (injected.length > 0) {
      fp++;
      assert.fail(`False positive on "${q}": ${JSON.stringify(injected)}`);
    }
  }

  // Gate 1: Card missing applies_when never triggers autoRecall
  const unscopedRes = searchVaultCards({ query: 'unscoped_probe_9134', limit: 3 });
  const unscopedHit = unscopedRes.results.find((r) => r.rel === '08-Mistakes/unscoped-missing-applies.md');
  assert.ok(unscopedHit, 'Explicit search still locates unscoped card');
  assert.equal(unscopedHit.autoRecall, false, 'Missing applies_when forces autoRecall === false');

  // Gate 2: Card whose not_when matches query is penalized and suppressed from autoRecall
  const notWhenRes = searchVaultCards({ query: 'Browser Web Streams ReadableStream backpressure', limit: 3 });
  const nwHit = notWhenRes.results.find((r) => r.rel === '08-Mistakes/node-stream-backpressure.md');
  assert.ok(nwHit, 'Explicit query returns card even when not_when boundary hits');
  assert.equal(nwHit.autoRecall, false, 'not_when match suppresses autoRecall');
  assert.equal(nwHit.notWhenSuppressed, true, 'not_when suppression flag emitted');

  // Verify cache hit vs in-place edit invalidation + recursive subdir cache invalidation + fallback parity
  const { CACHE_FILE } = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'memory-lib.mjs')).href);
  const cachedRes = searchVaultCards({ query: 'SQLite WAL SQLITE_BUSY', limit: 3 });
  assert.equal(cachedRes.fromCache, true);
  assert.ok(fs.existsSync(CACHE_FILE), 'hashed CACHE_FILE exists after memory-index --write');

  // Never expose the retained metadata to a caller or reuse it over changed cache bytes.
  cachedRes.results[0].tags.push('caller-only');
  const repeated = searchVaultCards({ query: 'SQLite WAL SQLITE_BUSY', limit: 3 });
  assert.equal(repeated.fromCache, true);
  assert.ok(!repeated.results[0].tags.includes('caller-only'));
  const snapshot = fs.readFileSync(CACHE_FILE, 'utf8');
  fs.writeFileSync(CACHE_FILE, '!' + snapshot.slice(1));
  assert.equal(searchVaultCards({ query: 'SQLite WAL SQLITE_BUSY' }).fromCache, false);
  fs.writeFileSync(CACHE_FILE, snapshot);
  assert.equal(searchVaultCards({ query: 'SQLite WAL SQLITE_BUSY' }).fromCache, true);

  // In-place file edit invalidation
  const editCardAbs = path.join(VAULT, '07-Tools', 'git-lfs-checkout-quirk.md');
  const prevText = fs.readFileSync(editCardAbs, 'utf8');
  fs.writeFileSync(editCardAbs, prevText + '\nAdditional anchor keyword: lfs_smudge_token_9942.\n', 'utf8');
  const afterEditRes = searchVaultCards({ query: 'lfs_smudge_token_9942', limit: 3 });
  assert.equal(afterEditRes.fromCache, false, 'in-place file edit automatically invalidates cache');
  assert.equal(afterEditRes.results[0].rel, '07-Tools/git-lfs-checkout-quirk.md', 'updated content searchable immediately');

  // Rebuild index, verify cache hit, then add a new card inside a 2nd-level subdirectory -> cache invalidates automatically
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-index.mjs'), '--write'], {
    env: process.env,
    stdio: 'ignore',
    windowsHide: true,
  });
  assert.equal(searchVaultCards({ query: 'SQLite WAL SQLITE_BUSY', limit: 3 }).fromCache, true);
  const nestedAbs = path.join(VAULT, '02-Projects', 'sub-app', 'nested-card.md');
  fs.mkdirSync(path.dirname(nestedAbs), { recursive: true });
  fs.writeFileSync(nestedAbs, `---
kind: project
title: Nested Subdir Probe nested_subdir_probe_4418
tags: [nested, sub-app]
status: approved
created: 2026-11-28
updated: 2026-11-28
applies_when: Searching nested project subdirectories without manual re-index
---
Found nested card nested_subdir_probe_4418.`, 'utf8');
  const nestedRes = searchVaultCards({ query: 'nested_subdir_probe_4418', limit: 3 });
  assert.equal(nestedRes.fromCache, false, 'new card in 2nd-level subdir invalidates cache automatically');
  assert.equal(nestedRes.results[0].rel, '02-Projects/sub-app/nested-card.md', 'nested card searchable immediately');

  // Re-index and verify delete-cache fallback parity
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-index.mjs'), '--write'], {
    env: process.env,
    stdio: 'ignore',
    windowsHide: true,
  });
  const cachedAfterRebuild = searchVaultCards({ query: 'SQLite WAL SQLITE_BUSY', limit: 3 });
  assert.equal(cachedAfterRebuild.fromCache, true);
  fs.unlinkSync(CACHE_FILE);
  const fallbackRes = searchVaultCards({ query: 'SQLite WAL SQLITE_BUSY', limit: 3 });
  assert.equal(fallbackRes.fromCache, false);
  assert.equal(fallbackRes.results[0].rel, cachedAfterRebuild.results[0].rel);

  console.log(`EVAL PASSED ✓ (cases=${positives.length + negatives.length} [POS TP=${tp}/${positives.length}, NEG FP=${fp}/${negatives.length}], applies_when/not_when gates + in-place/subdir cache invalidation ok)`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
