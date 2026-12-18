#!/usr/bin/env node
// test-suite.mjs — Fully isolated end-to-end test suite (uses temporary vault & temp cache, never touches user's live home)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-skill-test-'));
const VAULT = path.join(TMP_ROOT, 'vault');
const CACHE_DIR = path.join(TMP_ROOT, 'cache');
const BACKUP_DIR = path.join(TMP_ROOT, 'backups');

delete process.env.MEMORY_VAULT_CACHE_FILE;
delete process.env.CLAUDE_CONFIG_DIR;
const testHome = path.join(TMP_ROOT, 'test-home');
fs.mkdirSync(testHome);
const TEST_ENV = {
  ...process.env,
  HOME: testHome, USERPROFILE: testHome,
  MEMORY_VAULT_STATE_DIR: path.join(TMP_ROOT, 'state'),
  MEMORY_VAULT_DIR: VAULT,
  MEMORY_VAULT_CACHE_DIR: CACHE_DIR,
  MEMORY_VAULT_BACKUP_DIR: BACKUP_DIR,
};

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, e.name);
    const dp = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(sp, dp);
    else fs.copyFileSync(sp, dp);
  }
}

function runScript(relScript, args = []) {
  return execFileSync(process.execPath, [path.join(REPO_ROOT, relScript), ...args], {
    cwd: REPO_ROOT,
    env: TEST_ENV,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function runHook(relHook, stdinObj) {
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, relHook)], {
    cwd: REPO_ROOT,
    env: TEST_ENV,
    input: JSON.stringify(stdinObj),
    encoding: 'utf8',
    windowsHide: true,
  });
  return JSON.parse(out.trim());
}

class McpClient {
  constructor(env = TEST_ENV) {
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.proc = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-mcp-server.mjs')], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.closed = new Promise(resolve => this.proc.once('close', code => {
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error(`MCP exited before responding (code ${code})`));
      }
      this.pending.clear();
      resolve();
    }));
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const p = this.pending.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      }
    });
  }
  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.proc.kill();
        reject(new Error('MCP request timed out: ' + method));
      }, 60000);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.equal(Boolean(res.isError), false, `Tool ${name} error: ${res.content?.[0]?.text}`);
    return JSON.parse(res.content[0].text);
  }
  close() {
    this.proc.stdin.end();
    return this.closed;
  }
}

async function main() {
  console.log('=== AnchorDex End-to-End Test Suite ===');
  try {
    // 0. Initialize temp vault & git repo + check no BOM on repo manifests
    for (const rel of ['package.json', 'plugin.json', 'hooks.json', 'mcp_config.json.template', 'SKILL.md', 'README.md', 'README.zh-CN.md']) {
      const buf = fs.readFileSync(path.join(REPO_ROOT, rel));
      assert.ok(!(buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF), `${rel} must not have UTF-8 BOM`);
    }
    copyDir(path.join(REPO_ROOT, 'templates', 'vault'), VAULT);
    execFileSync('git', ['init'], { cwd: VAULT, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@localhost'], { cwd: VAULT, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: VAULT, stdio: 'ignore', windowsHide: true });
    runScript('scripts/memory-index.mjs', ['--write']);
    execFileSync('git', ['add', '-A'], { cwd: VAULT, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: VAULT, stdio: 'ignore', windowsHide: true });

    // 1. Test hooks (SessionStart, PreInvocation, PostToolUse, Stop)
    const convId = 'test-conv-1';
    const startOut = runHook('scripts/hook-session-start.mjs', { conversationId: convId, hookEventName: 'SessionStart' });
    assert.ok(startOut.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('Memory Vault'), 'SessionStart injects message');

    const preSkip = runHook('scripts/hook-pre-invocation.mjs', { conversationId: convId, transcriptPath: '/tmp/subagents/a/transcript.jsonl', lastUserInput: '<USER_REQUEST>PowerShell 5.1 BOM</USER_REQUEST>' });
    assert.deepEqual(preSkip, {}, 'PreInvocation skips subagents');

    const preHit = runHook('scripts/hook-pre-invocation.mjs', { conversationId: convId, lastUserInput: '<USER_REQUEST>PowerShell 5.1 .ps1 BOM encoding mojibake</USER_REQUEST>' });
    assert.ok((preHit.injectSteps?.[0]?.systemMessage?.systemMessage || '').includes('example-bom-encoding-trap'), 'PreInvocation recalls matching card');

    const preNeg = runHook('scripts/hook-pre-invocation.mjs', { conversationId: convId + '-neg', lastUserInput: '<USER_REQUEST>Write a PowerShell script to rename jpg files</USER_REQUEST>' });
    assert.deepEqual(preNeg, {}, 'PreInvocation abstains on unrelated PowerShell prompt');

    // Direct git-bypass write without PostToolUse -> Stop must block twice if unfixed
    const dNow = new Date();
    const today = dNow.getFullYear() + '-' + String(dNow.getMonth() + 1).padStart(2, '0') + '-' + String(dNow.getDate()).padStart(2, '0');
    const badRel = '08-Mistakes/中文 git-bypass-bad.md';
    const badAbs = path.join(VAULT, badRel.replace(/\//g, path.sep));
    fs.writeFileSync(badAbs, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(`---\nkind: mistake\ntitle: Bad\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\n---\n\nBody.\n`, 'utf8')]));

    const stop1 = runHook('scripts/hook-stop.mjs', { conversationId: convId, terminationReason: 'NO_TOOL_CALL', continuationActive: false });
    assert.equal(stop1.decision, 'continue');
    assert.ok(stop1.reason.includes('[git-delta]'));
    assert.ok(!(fs.readFileSync(badAbs)[0] === 0xEF), 'Stop strips UTF-8 BOM');

    const stop2 = runHook('scripts/hook-stop.mjs', { conversationId: convId, terminationReason: 'NO_TOOL_CALL', continuationActive: false });
    assert.equal(stop2.decision, 'continue', 'Stop must still block unfixed card on 2nd Stop');

    const stopCont = runHook('scripts/hook-stop.mjs', { conversationId: convId, terminationReason: 'NO_TOOL_CALL', continuationActive: true });
    assert.deepEqual(stopCont, {}, 'Stop respects continuationActive loop guard');

    fs.writeFileSync(badAbs, `---\nkind: mistake\ntitle: Fixed\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Testing stop hook pass\n---\n\nBody.\n`, 'utf8');
    const stopFixed = runHook('scripts/hook-stop.mjs', { conversationId: convId, terminationReason: 'NO_TOOL_CALL', continuationActive: false });
    assert.deepEqual(stopFixed, {}, 'Stop passes after fix');

    const postOut = runHook('scripts/hook-post-tool.mjs', { conversationId: convId, toolCall: { name: 'write_file', args: { Path: badAbs } } });
    assert.deepEqual(postOut, {});
    fs.unlinkSync(badAbs);
    runScript('scripts/memory-index.mjs', ['--write']);

    // 2. Test stdio MCP server (init, search, write gates, correct, verify, audit, harvest)
    const client = new McpClient();
    try {
      const init = await client.request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' } });
      assert.equal(init.serverInfo.name, 'memory-vault');
      const pkgMeta = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
      assert.equal(init.serverInfo.version, pkgMeta.version, `serverInfo.version matches package.json ${pkgMeta.version}`);
      client.notify('notifications/initialized', {});

      const list = await client.request('tools/list');
      assert.equal(list.tools.length, 8);

      const idx = await client.callTool('memory_index', { action: 'read', include_audit: true });
      assert.ok(idx.content.includes('Memory Vault Index'));
      assert.ok(idx.audit.scanned >= 2);

      // Verify FAIL -> isError=true, ok=false, skips index rebuild
      const failPath = path.join(os.homedir(), 'no-such-vault-anchor-xyz', 'definitely-missing-file.mjs');
      const badWrite = await client.request('tools/call', {
        name: 'memory_write',
        arguments: {
          rel: '08-Mistakes/_fail-verify.md',
          kind: 'mistake',
          title: 'Broken Anchor',
          tags: ['test'],
          applies_when: 'Testing failed anchor rejection',
          body: `Anchor path: \`${failPath}\`.`,
        },
      });
      assert.equal(Boolean(badWrite.isError), true, 'memory_write returns isError=true when verify fails');
      const badBody = JSON.parse(badWrite.content[0].text);
      assert.equal(badBody.ok, false);
      assert.equal(badBody.verifyPassed, false);
      assert.equal(badBody.committed, false);
      assert.ok(!fs.existsSync(path.join(VAULT, badBody.rel)));
      const absent = await client.callTool('memory_search', { query: 'Broken Anchor' });
      assert.ok(!absent.results.some(hit => hit.rel === badBody.rel));
      assert.equal(badBody.index?.skipped, true);
      assert.ok(!fs.readFileSync(path.join(VAULT, '00-System', 'INDEX-full.md'), 'utf8').includes('_fail-verify.md'));

      // Omitted verified_at stays omitted; draft omits verified_at even if supplied
      const goodFile = path.join(REPO_ROOT, 'scripts', 'memory-verify.mjs');
      const okWr = await client.callTool('memory_write', {
        rel: '08-Mistakes/_good-card.md',
        kind: 'mistake',
        title: 'Good Scoped Card',
        tags: ['test', 'verify'],
        applies_when: 'Testing valid card creation without fabricated verified_at',
        body: `Verified script path: \`${goodFile}\` (tested locally). See scripts/memory-verify.mjs:1.\n\nLegacy claim: 999.`,
      });
      assert.equal(okWr.ok, true);
      assert.equal(okWr.verifyPassed, true);
      assert.ok(okWr.verify.checks > 0, 'Valid anchor actually checked');
      assert.ok(!fs.readFileSync(path.join(VAULT, '00-System/INDEX-full.md'), 'utf8').includes(badBody.rel));
      const goodAbs = path.join(VAULT, '08-Mistakes', '_good-card.md');
      assert.ok(!/^verified_at:/m.test(fs.readFileSync(goodAbs, 'utf8')), 'omitted verified_at is not fabricated');

      const before = fs.readFileSync(goodAbs);
      const overwrite = await client.request('tools/call', {
        name: 'memory_write',
        arguments: { rel: okWr.rel, kind: 'mistake', title: 'Rejected', tags: ['write'],
          applies_when: 'Testing overwrite rejection', body: 'There are 999 vault cards.', overwrite: true },
      });
      assert.equal(overwrite.isError, true);
      assert.equal(JSON.parse(overwrite.content[0].text).committed, false);
      assert.deepEqual(fs.readFileSync(goodAbs), before, 'Rejected overwrite must preserve the original');
      const invalidSearch = await client.request('tools/call', { name: 'memory_search', arguments: {} });
      assert.equal(invalidSearch.isError, true);

      const draftWr = await client.callTool('memory_write', {
        rel: '08-Mistakes/_draft-card.md',
        kind: 'mistake',
        title: 'Draft Card',
        tags: ['test'],
        status: 'draft',
        verified_at: today,
        applies_when: 'Testing draft omits verified_at',
        body: 'Deduced behavior, unverified (' + today + ').',
      });
      assert.equal(draftWr.ok, true);
      assert.ok(!/^verified_at:/m.test(fs.readFileSync(path.join(VAULT, '08-Mistakes', '_draft-card.md'), 'utf8')));

      await client.callTool('memory_correct', {
        rel: draftWr.rel, claim: 'legacy', actual: 'updated', verify: true,
      });
      assert.doesNotMatch(fs.readFileSync(path.join(VAULT, draftWr.rel), 'utf8'), /^verified_at:/m);
      const draftSearch = await client.callTool('memory_search', { query: 'Draft Card' });
      assert.equal(draftSearch.results.find(r => r.rel === draftWr.rel).autoRecall, false);

      // Correction + supersede + read notice
      const corr = await client.callTool('memory_correct', {
        rel: '08-Mistakes/_good-card.md',
        claim: '999',
        actual: 'Verified dynamic check',
        cmd: 'node scripts/memory-verify.mjs --all',
        verify: true,
      });
      assert.equal(corr.ok, true);
      assert.ok(fs.readFileSync(goodAbs, 'utf8').includes('CORRECTION'));
      assert.ok(/^verified_at:/m.test(fs.readFileSync(goodAbs, 'utf8')));

      await client.callTool('memory_correct', {
        rel: '08-Mistakes/_draft-card.md',
        supersede_target: '08-Mistakes/_good-card.md',
      });
      const supRead = await client.callTool('memory_read', { rel: '08-Mistakes/_draft-card.md' });
      assert.equal(supRead.meta.status, 'superseded');
      assert.ok(supRead.notice.includes('_good-card.md'));

      const search = await client.callTool('memory_search', { query: 'Good Scoped Card', limit: 5 });
      assert.ok(search.results.some((r) => r.rel === '08-Mistakes/_good-card.md'));
      assert.ok(!search.results.some((r) => r.rel === '08-Mistakes/_draft-card.md'), 'retired card hidden by default');

      const verifyRes = await client.callTool('memory_verify', { rel: '08-Mistakes/_good-card.md', audit: true });
      assert.equal(verifyRes.exitCode, 0);
      assert.equal(verifyRes.audit.tiers.star1, 0);

      // The in-process RW lock cannot coordinate independent servers.
      const second = new McpClient();
      try {
        await second.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'other', version: '1' } });
        second.notify('notifications/initialized');
        await Promise.all([client, second].map((server, i) => server.callTool('memory_correct', {
          rel: okWr.rel, claim: 'old' + i, actual: 'concurrent-result-' + i,
        })));
        for (const i of [0, 1]) assert.ok(fs.readFileSync(goodAbs, 'utf8').includes('concurrent-result-' + i));
      } finally {
        await second.close();
      }

      const harvestRes = await client.callTool('memory_harvest', { days: 1, client: 'claude', limit: 5 });
      assert.ok(Array.isArray(harvestRes.sessions));
    } finally {
      await client.close();
    }

    // 3. Test template parity (references/card-format.md === templates/vault/00-System/memory-vault-card-format.md)
    assert.equal(
      Buffer.compare(
        fs.readFileSync(path.join(REPO_ROOT, 'references', 'card-format.md')),
        fs.readFileSync(path.join(REPO_ROOT, 'templates', 'vault', '00-System', 'memory-vault-card-format.md')),
      ),
      0,
      'references/card-format.md must match templates/vault/00-System/memory-vault-card-format.md byte-for-byte',
    );

    // 4. Test installer targets: skill, claude (~/.claude.json preserving existing keys), antigravity (--vault no split-brain & no \\)
    const customSkillDst = path.join(TMP_ROOT, 'installed-skill');
    runScript('scripts/install.mjs', ['--target', 'skill', '--skill-dir', customSkillDst, '--vault', VAULT, '--no-mcp']);
    assert.ok(fs.existsSync(path.join(customSkillDst, 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(customSkillDst, 'scripts', 'memory-mcp-server.mjs')));
    assert.ok(fs.existsSync(path.join(customSkillDst, 'references', 'card-format.md')));

    // 4b. Claude target writes ~/.claude.json preserving existing fields
    const mockHome = path.join(TMP_ROOT, 'mock-home');
    fs.mkdirSync(mockHome, { recursive: true });
    const claudeJson = path.join(mockHome, '.claude.json');
    fs.writeFileSync(claudeJson, JSON.stringify({ theme: 'dark', mcpServers: { existingTool: { command: 'echo' } } }, null, 2), 'utf8');
    const mockCache = path.join(TMP_ROOT, 'mock-cache');
    const mockEnv = {
      ...process.env,
      HOME: mockHome,
      USERPROFILE: mockHome,
      MEMORY_VAULT_CACHE_DIR: mockCache,
    };
    delete mockEnv.MEMORY_VAULT_DIR;
    delete mockEnv.MEMORY_VAULT_CACHE_FILE;
    delete mockEnv.CLAUDE_CONFIG_DIR;

    const claudeVault = path.join(TMP_ROOT, 'claude-vault');
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'claude', '--vault', claudeVault], {
      cwd: REPO_ROOT, env: mockEnv, encoding: 'utf8', windowsHide: true,
    });
    const claudeCfg = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    assert.equal(claudeCfg.theme, 'dark', 'Claude installer preserves top-level fields in ~/.claude.json');
    assert.deepEqual(claudeCfg.mcpServers.existingTool, { command: 'echo' }, 'Claude installer preserves existing mcpServers');
    assert.ok(claudeCfg.mcpServers.memory_vault?.command, 'Claude installer registers memory_vault in ~/.claude.json');
    assert.ok(!fs.existsSync(path.join(mockHome, '.claude', '.mcp.json')), 'Claude installer does not create bogus ~/.claude/.mcp.json');

    // 4c. Antigravity --vault custom: hooks.json has no literal \\, plugin-config.json syncs hooks + index --init without MEMORY_VAULT_DIR
    const agyCustomVault = path.join(TMP_ROOT, 'agy-custom-vault');
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'antigravity', '--vault', agyCustomVault], {
      cwd: REPO_ROOT, env: mockEnv, encoding: 'utf8', windowsHide: true,
    });
    const agyDest = path.join(mockHome, '.gemini', 'config', 'plugins', 'memory-vault');
    const hooksJson = JSON.parse(fs.readFileSync(path.join(agyDest, 'hooks.json'), 'utf8'));
    const startCmd = hooksJson['memory-vault-session-start'].SessionStart[0].command;
    const preCmd = hooksJson['memory-vault-pre-invocation'].PreInvocation[0].command;
    const postCmd = hooksJson['memory-vault-write-guard'].PostToolUse[0].hooks[0].command;
    const stopCmd = hooksJson['memory-vault-stop-check'].Stop[0].command;
    for (const c of [startCmd, preCmd, postCmd, stopCmd]) {
      assert.ok(!c.includes('\\\\'), `hooks.json command must not contain literal double backslash: ${c}`);
    }
    const pluginCfg = JSON.parse(fs.readFileSync(path.join(agyDest, 'plugin-config.json'), 'utf8'));
    assert.equal(path.resolve(pluginCfg.vaultDir), path.resolve(agyCustomVault), 'plugin-config.json stores custom vaultDir');

    // Verify memory-index --init --write from Antigravity plugin layout finds skills/memory-vault/references/card-format.md
    fs.rmSync(path.join(agyCustomVault, '00-System', 'memory-vault-card-format.md'));
    execFileSync(process.execPath, [path.join(agyDest, 'scripts', 'memory-index.mjs'), '--init', '--write'], {
      cwd: agyDest, env: mockEnv, encoding: 'utf8', windowsHide: true,
    });
    assert.ok(fs.existsSync(path.join(agyCustomVault, '00-System', 'memory-vault-card-format.md')), 'Antigravity --init copies card-format.md');

    // Test non-git vault hooks via installed Antigravity plugin scripts WITHOUT MEMORY_VAULT_DIR env set!
    const nonGitConv = 'non-git-conv-' + Date.now();
    const startAgy = JSON.parse(execFileSync(process.execPath, [path.join(agyDest, 'scripts', 'hook-session-start.mjs')], {
      cwd: agyDest, env: mockEnv, input: JSON.stringify({ conversationId: nonGitConv }), encoding: 'utf8', windowsHide: true,
    }));
    assert.ok((startAgy.injectSteps?.[0]?.systemMessage?.systemMessage || '').includes('Cards:'), 'SessionStart reads custom vault via plugin-config.json');

    const preAgy = JSON.parse(execFileSync(process.execPath, [path.join(agyDest, 'scripts', 'hook-pre-invocation.mjs')], {
      cwd: agyDest, env: mockEnv, input: JSON.stringify({ conversationId: nonGitConv, lastUserInput: '<USER_REQUEST>PowerShell 5.1 BOM encoding UTF-8</USER_REQUEST>' }), encoding: 'utf8', windowsHide: true,
    }));
    assert.ok((preAgy.injectSteps?.[0]?.systemMessage?.systemMessage || '').includes('example-bom-encoding-trap'), 'PreInvocation queries custom vault via plugin-config.json');

    // Non-git vault PostToolUse bad card must NOT enter INDEX until fixed, and Stop must block on 1st AND 2nd call
    const nonGitBadRel = '08-Mistakes/_nongit-bad.md';
    const nonGitBadAbs = path.join(agyCustomVault, nonGitBadRel.replace(/\//g, path.sep));
    fs.writeFileSync(nonGitBadAbs, `---\nkind: mistake\ntitle: NonGit Bad Card\ntags: [test]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\n---\n\nMissing applies_when!\n`, 'utf8');
    execFileSync(process.execPath, [path.join(agyDest, 'scripts', 'hook-post-tool.mjs')], {
      cwd: agyDest, env: mockEnv, input: JSON.stringify({ conversationId: nonGitConv, toolCall: { name: 'write_file', args: { Path: nonGitBadAbs } } }), encoding: 'utf8', windowsHide: true,
    });
    assert.ok(!fs.readFileSync(path.join(agyCustomVault, '00-System', 'INDEX-full.md'), 'utf8').includes('_nongit-bad.md'), 'PostToolUse does not index unverified card before Stop');

    const ngStop1 = JSON.parse(execFileSync(process.execPath, [path.join(agyDest, 'scripts', 'hook-stop.mjs')], {
      cwd: agyDest, env: mockEnv, input: JSON.stringify({ conversationId: nonGitConv, terminationReason: 'NO_TOOL_CALL', continuationActive: false }), encoding: 'utf8', windowsHide: true,
    }));
    assert.equal(ngStop1.decision, 'continue', 'non-git Stop #1 blocks bad card');

    const ngStop2 = JSON.parse(execFileSync(process.execPath, [path.join(agyDest, 'scripts', 'hook-stop.mjs')], {
      cwd: agyDest, env: mockEnv, input: JSON.stringify({ conversationId: nonGitConv, terminationReason: 'NO_TOOL_CALL', continuationActive: false }), encoding: 'utf8', windowsHide: true,
    }));
    assert.equal(ngStop2.decision, 'continue', 'non-git Stop #2 still blocks unfixed bad card');

    fs.writeFileSync(nonGitBadAbs, `---\nkind: mistake\ntitle: NonGit Fixed Card\ntags: [test]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Testing non-git Stop hook fix and index rebuild\n---\n\nFixed.\n`, 'utf8');
    const ngStopPass = JSON.parse(execFileSync(process.execPath, [path.join(agyDest, 'scripts', 'hook-stop.mjs')], {
      cwd: agyDest, env: mockEnv, input: JSON.stringify({ conversationId: nonGitConv, terminationReason: 'NO_TOOL_CALL', continuationActive: false }), encoding: 'utf8', windowsHide: true,
    }));
    assert.deepEqual(ngStopPass, {}, 'non-git Stop passes after fix');
    assert.ok(!fs.existsSync(path.join(agyDest, '.state', `${nonGitConv}.json`)), 'stateFile cleaned up after Stop passes');
    assert.ok(fs.readFileSync(path.join(agyCustomVault, '00-System', 'INDEX-full.md'), 'utf8').includes('_nongit-bad.md'), 'Stop rebuilds index once card passes');

    // 5. Cold-start simulation from an unrelated user project CWD (only SKILL.md + scripts/ + references/, missing vault)
    const bareSkill = path.join(TMP_ROOT, 'bare-skill');
    fs.mkdirSync(bareSkill, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'SKILL.md'), path.join(bareSkill, 'SKILL.md'));
    copyDir(path.join(REPO_ROOT, 'scripts'), path.join(bareSkill, 'scripts'));
    copyDir(path.join(REPO_ROOT, 'references'), path.join(bareSkill, 'references'));
    const userProjectCwd = path.join(TMP_ROOT, 'unrelated-project');
    fs.mkdirSync(userProjectCwd, { recursive: true });
    const coldVault = path.join(TMP_ROOT, 'cold-vault');
    const coldCache = path.join(TMP_ROOT, 'cold-cache');
    const coldEnv = { ...process.env, MEMORY_VAULT_DIR: coldVault, MEMORY_VAULT_CACHE_DIR: coldCache };
    execFileSync(process.execPath, [path.join(bareSkill, 'scripts', 'memory-index.mjs'), '--init', '--write'], {
      cwd: userProjectCwd, env: coldEnv, encoding: 'utf8', windowsHide: true,
    });
    assert.ok(fs.existsSync(path.join(coldVault, '00-System', 'INDEX.md')));
    assert.ok(fs.existsSync(path.join(coldVault, '00-System', 'memory-vault-card-format.md')));
    assert.ok(fs.existsSync(path.join(coldVault, '08-Mistakes')));
    const coldCardAbs = path.join(coldVault, '08-Mistakes', 'cold-start-check.md');
    fs.writeFileSync(coldCardAbs, `---\nkind: mistake\ntitle: Cold Start CLI Check\ntags: [cold-start, cli]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Running memory-vault from unrelated workspace via CLI fallback\n---\n\nResolved script from SKILL_DIR.\n`, 'utf8');
    execFileSync(process.execPath, [path.join(bareSkill, 'scripts', 'memory-verify.mjs'), '08-Mistakes/cold-start-check.md'], {
      cwd: userProjectCwd, env: coldEnv, encoding: 'utf8', windowsHide: true,
    });
    execFileSync(process.execPath, [path.join(bareSkill, 'scripts', 'memory-index.mjs'), '--write'], {
      cwd: userProjectCwd, env: coldEnv, encoding: 'utf8', windowsHide: true,
    });
    const cliSearch = execFileSync(process.execPath, [path.join(bareSkill, 'scripts', 'memory-search.mjs'), 'unrelated workspace CLI fallback', '--json'], {
      cwd: userProjectCwd, env: coldEnv, encoding: 'utf8', windowsHide: true,
    });
    assert.ok(JSON.parse(cliSearch).results.some((r) => r.rel === '08-Mistakes/cold-start-check.md'), 'Cold-start CLI search finds newly written card');

    // 6. Test --target auto & --target dsh (only pre-existing clients installed, plugin-config.json sync across skill bundles)
    const autoHome = path.join(TMP_ROOT, 'auto-home');
    fs.mkdirSync(path.join(autoHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(autoHome, '.dsh'), { recursive: true });
    const autoVault = path.join(TMP_ROOT, 'auto-vault');
    const autoEnv = { ...process.env, HOME: autoHome, USERPROFILE: autoHome, MEMORY_VAULT_CACHE_DIR: path.join(TMP_ROOT, 'auto-cache') };
    delete autoEnv.MEMORY_VAULT_DIR;
    delete autoEnv.MEMORY_VAULT_CACHE_FILE;
    delete autoEnv.CLAUDE_CONFIG_DIR;

    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'auto', '--vault', autoVault], {
      cwd: REPO_ROOT, env: autoEnv, encoding: 'utf8', windowsHide: true,
    });
    const dshSkillDir = path.join(autoHome, '.dsh', 'skills', 'memory-vault');
    const claudeSkillDir = path.join(autoHome, '.claude', 'skills', 'memory-vault');
    assert.ok(fs.existsSync(path.join(dshSkillDir, 'SKILL.md')), '--target auto installs DSH skill when ~/.dsh exists');
    assert.ok(fs.existsSync(path.join(claudeSkillDir, 'SKILL.md')), '--target auto installs Claude skill when ~/.claude exists');
    assert.ok(fs.existsSync(path.join(autoHome, '.claude.json')), '--target auto registers Claude MCP in ~/.claude.json');
    assert.ok(!fs.existsSync(path.join(autoHome, '.codex')), '--target auto must NOT create absent ~/.codex');
    assert.ok(!fs.existsSync(path.join(autoHome, '.cursor')), '--target auto must NOT create absent ~/.cursor');
    assert.ok(!fs.existsSync(path.join(autoHome, '.gemini')), '--target auto must NOT create absent ~/.gemini');

    assert.equal(path.resolve(JSON.parse(fs.readFileSync(path.join(dshSkillDir, 'plugin-config.json'), 'utf8')).vaultDir), path.resolve(autoVault));
    assert.equal(path.resolve(JSON.parse(fs.readFileSync(path.join(claudeSkillDir, 'plugin-config.json'), 'utf8')).vaultDir), path.resolve(autoVault));

    // Write a card directly into autoVault, rebuild via DSH bundle CLI (NO MEMORY_VAULT_DIR env), search from Claude bundle CLI
    const sharedRel = '07-Tools/auto-detect-sync-card.md';
    fs.writeFileSync(path.join(autoVault, sharedRel.replace(/\//g, path.sep)), `---\nkind: tool\ntitle: AutoTargetSyncProbe_7741\ntags: [auto, sync]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Testing --target auto plugin-config sync without MEMORY_VAULT_DIR\n---\n\nSynced across CLI bundles.\n`, 'utf8');
    execFileSync(process.execPath, [path.join(dshSkillDir, 'scripts', 'memory-index.mjs'), '--write'], {
      cwd: TMP_ROOT, env: autoEnv, encoding: 'utf8', windowsHide: true,
    });
    const fromDshSearch = JSON.parse(execFileSync(process.execPath, [path.join(dshSkillDir, 'scripts', 'memory-search.mjs'), 'AutoTargetSyncProbe_7741', '--json'], {
      cwd: TMP_ROOT, env: autoEnv, encoding: 'utf8', windowsHide: true,
    }));
    const fromClaudeSearch = JSON.parse(execFileSync(process.execPath, [path.join(claudeSkillDir, 'scripts', 'memory-search.mjs'), 'AutoTargetSyncProbe_7741', '--json'], {
      cwd: TMP_ROOT, env: autoEnv, encoding: 'utf8', windowsHide: true,
    }));
    assert.ok(fromDshSearch.results.some((r) => r.rel === sharedRel), 'DSH bundle resolves custom vault via plugin-config.json');
    assert.ok(fromClaudeSearch.results.some((r) => r.rel === sharedRel), 'Claude bundle resolves custom vault via plugin-config.json');

    // 7. Test --status cross-client inspection (read-only, exit 0, no MISMATCH)
    const statusOut = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--status'], {
      cwd: REPO_ROOT, env: autoEnv, encoding: 'utf8', windowsHide: true,
    });
    assert.ok(statusOut.includes('=== AnchorDex Status (read-only) ==='));
    assert.ok(statusOut.includes('Claude Code: skill=yes, mcp=registered'));
    assert.ok(statusOut.includes('DSH: skill=yes, mcp=N/A'));
    assert.ok(!statusOut.includes('MISMATCH'), `Unexpected mismatch in --status output:\n${statusOut}`);

    // 8. Test writeFileAtomic() & multi-line YAML tags parsing
    const { writeFileAtomic, parseCard } = await import(new URL('../scripts/memory-lib.mjs', import.meta.url).href);
    const atomicDir = path.join(TMP_ROOT, 'atomic-dir');
    const atomicTarget = path.join(atomicDir, 'sample.txt');
    writeFileAtomic(atomicTarget, 'first-payload\n');
    writeFileAtomic(atomicTarget, 'second-payload-unicode-中文\n');
    assert.equal(fs.readFileSync(atomicTarget, 'utf8'), 'second-payload-unicode-中文\n');
    const leftovers = fs.readdirSync(atomicDir).filter((n) => n.includes('.tmp.'));
    assert.equal(leftovers.length, 0, 'writeFileAtomic leaves zero .tmp.* files');

    const blockCardText = [
      '---',
      'kind: tool',
      'title: Multi-line YAML Tags Card',
      'tags:',
      '  - alpha-block',
      '  - "beta, comma"',
      '  - windows',
      'status: approved',
      `created: ${today}`,
      `updated: ${today}`,
      'applies_when: Testing multi-line YAML block tag lists and quoted items',
      '---',
      '',
      'Body content.',
    ].join('\n');
    const parsedBlock = parseCard(blockCardText);
    assert.deepEqual(parsedBlock.fm.tags, ['alpha-block', 'beta, comma', 'windows'], 'parseCard supports multi-line YAML lists');
    const parsedInline = parseCard('---\ntags: ["a, b", c]\n---\n\nBody');
    assert.deepEqual(parsedInline.fm.tags, ['a, b', 'c'], 'parseCard supports quoted inline list items with commas');

    // 9 & 10. Pure MCP zero-init cold start, invalid URI encoding -32602, & Cross-agent E2E roundtrip
    const mcpColdVault = path.join(TMP_ROOT, 'mcp-cold-vault');
    const mcpColdCache = path.join(TMP_ROOT, 'mcp-cold-cache');
    const mcpColdEnv = { ...process.env, MEMORY_VAULT_DIR: mcpColdVault, MEMORY_VAULT_CACHE_DIR: mcpColdCache, MEMORY_VAULT_BACKUP_DIR: path.join(TMP_ROOT, 'mcp-cold-bk') };
    const coldMcp = new McpClient(mcpColdEnv);
    try {
      await coldMcp.request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'cold-agent', version: '1.0' } });
      coldMcp.notify('notifications/initialized', {});

      // Invalid percent encoding in resources/read returns -32602 instead of internal -32603
      await assert.rejects(
        coldMcp.request('resources/read', { uri: 'memory://card/%ZZ' }),
        (err) => JSON.parse(err.message).code === -32602,
        'resources/read rejects malformed percent-encoding with -32602',
      );

      // Pure MCP cold start: vault dir does not exist yet -> memory_index({ action: 'read' }) auto-initializes
      const coldIdx = await coldMcp.callTool('memory_index', { action: 'read' });
      assert.ok(coldIdx.content.includes('Memory Vault Index'), 'Pure MCP memory_index read auto-initializes missing vault');
      assert.ok(fs.existsSync(path.join(mcpColdVault, '00-System', 'INDEX.md')));
      assert.ok(fs.existsSync(path.join(mcpColdVault, '00-System', 'memory-vault-card-format.md')));

      // Cross-agent sharing: Agent A (MCP) writes card -> Agent B (separate CLI process) searches -> Agent A corrects -> both see update
      await coldMcp.callTool('memory_write', {
        rel: '07-Tools/cross-agent-relay.md',
        kind: 'tool',
        title: 'CrossAgentToken_9812',
        tags: ['cross-agent', 'mcp', 'cli'],
        applies_when: 'Testing live cross-agent read/write between MCP server and separate CLI agent',
        body: 'Initial verified fact (tested locally): legacy flag is `--old-mode`.',
      });

      const agentBSearch = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-search.mjs'), 'CrossAgentToken_9812', '--json'], {
        cwd: userProjectCwd, env: mcpColdEnv, encoding: 'utf8', windowsHide: true,
      }));
      assert.equal(agentBSearch.results[0].rel, '07-Tools/cross-agent-relay.md', 'Agent B (CLI) immediately finds card written by Agent A (MCP)');

      await coldMcp.callTool('memory_correct', {
        rel: '07-Tools/cross-agent-relay.md',
        claim: '--old-mode',
        actual: 'CorrectedFlag_8821',
        cmd: 'node scripts/memory-verify.mjs --all',
        verify: true,
      });

      const agentARead = await coldMcp.callTool('memory_read', { rel: '07-Tools/cross-agent-relay.md' });
      assert.ok(agentARead.content.includes('CorrectedFlag_8821'), 'Agent A (MCP) reads correction block');
      const agentBCorrected = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-search.mjs'), 'CorrectedFlag_8821', '--json'], {
        cwd: userProjectCwd, env: mcpColdEnv, encoding: 'utf8', windowsHide: true,
      }));
      assert.equal(agentBCorrected.results[0].rel, '07-Tools/cross-agent-relay.md', 'Agent B (CLI) reads updated correction cleanly');

      // CLI path traversal guard + arg parser collision resistance
      for (const scriptName of ['memory-correct.mjs', 'memory-verify.mjs']) {
        let travExit = 0;
        try {
          execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', scriptName), '../outside.md'], {
            cwd: REPO_ROOT, env: mcpColdEnv, stdio: 'ignore', windowsHide: true,
          });
        } catch (e) { travExit = e.status || 1; }
        assert.ok(travExit !== 0, `${scriptName} rejects path traversal ../outside.md`);
      }

      // Multi-line YAML tags card written directly is searchable via CLI & library
      const mlCardRel = '07-Tools/multiline-tags-probe.md';
      fs.writeFileSync(path.join(mcpColdVault, mlCardRel.replace(/\//g, path.sep)), blockCardText, 'utf8');
      execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-index.mjs'), '--write'], {
        cwd: REPO_ROOT, env: mcpColdEnv, stdio: 'ignore', windowsHide: true,
      });
      const mlSearch = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-search.mjs'), 'alpha-block', '--json'], {
        cwd: REPO_ROOT, env: mcpColdEnv, encoding: 'utf8', windowsHide: true,
      }));
      assert.equal(mlSearch.results[0].rel, mlCardRel, 'Multi-line YAML tags card indexed and searchable');

      // Ensure --claim "--flag-like" does not collide with positional TARGET in memory-correct.mjs
      execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-correct.mjs'), mlCardRel, '--claim', '--old-flag', '--actual', 'Body content ok'], {
        cwd: REPO_ROOT, env: mcpColdEnv, stdio: 'ignore', windowsHide: true,
      });
      assert.ok(fs.readFileSync(path.join(mcpColdVault, mlCardRel.replace(/\//g, path.sep)), 'utf8').includes('--old-flag'));
    } finally {
      await coldMcp.close();
    }

    // 11. Codex idempotent --vault switch (TOML update, backup cap <= 3, clean --status) & --uninstall safety
    const switchHome = path.join(TMP_ROOT, 'switch-home');
    fs.mkdirSync(path.join(switchHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(switchHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(switchHome, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(switchHome, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(switchHome, '.dsh'), { recursive: true });
    const codexToml = path.join(switchHome, '.codex', 'config.toml');
    fs.writeFileSync(codexToml, 'model = "gpt-5"\n\n[mcp_servers.other_tool]\ncommand = "echo"\n', 'utf8');
    fs.writeFileSync(path.join(switchHome, '.claude.json'), JSON.stringify({ theme: 'light', mcpServers: { otherClaude: { command: 'node' } } }, null, 2) + '\n', 'utf8');
    const switchEnv = { ...process.env, HOME: switchHome, USERPROFILE: switchHome, MEMORY_VAULT_CACHE_DIR: path.join(TMP_ROOT, 'switch-cache') };
    delete switchEnv.MEMORY_VAULT_DIR;
    delete switchEnv.MEMORY_VAULT_CACHE_FILE;
    delete switchEnv.CLAUDE_CONFIG_DIR;

    const vaultA = path.join(TMP_ROOT, 'vault-A');
    const vaultB = path.join(TMP_ROOT, 'vault-B');
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'codex', '--vault', vaultA], {
      cwd: REPO_ROOT, env: switchEnv, stdio: 'ignore', windowsHide: true,
    });
    for (let k = 0; k < 5; k++) {
      const vTarget = k % 2 === 0 ? vaultB : vaultA;
      execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'codex', '--vault', vTarget], {
        cwd: REPO_ROOT, env: switchEnv, stdio: 'ignore', windowsHide: true,
      });
    }
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'all', '--vault', vaultB], {
      cwd: REPO_ROOT, env: switchEnv, stdio: 'ignore', windowsHide: true,
    });
    const tomlAfter = fs.readFileSync(codexToml, 'utf8');
    assert.ok(tomlAfter.includes('model = "gpt-5"'), 'Codex TOML update preserves top-level config');
    assert.ok(tomlAfter.includes('[mcp_servers.other_tool]'), 'Codex TOML update preserves unrelated MCP server');
    assert.ok(!tomlAfter.includes(vaultA.replace(/\\/g, '\\\\')), 'Codex TOML replaced old vaultA path cleanly');
    assert.ok(tomlAfter.includes(vaultB.replace(/\\/g, '\\\\')), 'Codex TOML updated MEMORY_VAULT_DIR to vaultB');
    const codexBackups = fs.readdirSync(path.join(switchHome, '.codex')).filter((n) => n.startsWith('config.toml.bak-'));
    assert.ok(codexBackups.length <= 3, `Backup count capped at <= 3 (actual=${codexBackups.length})`);

    const switchStatus = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--status'], {
      cwd: REPO_ROOT, env: switchEnv, encoding: 'utf8', windowsHide: true,
    });
    assert.ok(!switchStatus.includes('MISMATCH'), `Codex/All --status clean after --vault switch:\n${switchStatus}`);

    // Create a user card in vaultB, then uninstall all -> user card & other MCP servers remain, AnchorDex bundles/entries removed
    const keepCard = path.join(vaultB, '08-Mistakes', 'keep-user-data.md');
    fs.writeFileSync(keepCard, '---\nkind: mistake\ntitle: User Card\ntags: [keep]\nstatus: approved\ncreated: 2026-11-28\nupdated: 2026-11-28\napplies_when: Never deleted by uninstall\n---\n\nImportant user data.\n', 'utf8');
    const uninstOut = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--uninstall', '--target', 'all', '--vault', vaultB], {
      cwd: REPO_ROOT, env: switchEnv, encoding: 'utf8', windowsHide: true,
    });
    assert.ok(uninstOut.includes('UNINSTALL_COMPLETE'));
    assert.ok(!fs.existsSync(path.join(switchHome, '.gemini', 'config', 'plugins', 'memory-vault')), 'Antigravity plugin removed');
    assert.ok(!fs.existsSync(path.join(switchHome, '.claude', 'skills', 'memory-vault')), 'Claude skill removed');
    assert.ok(!fs.existsSync(path.join(switchHome, '.codex', 'skills', 'memory-vault')), 'Codex skill removed');
    assert.ok(!fs.existsSync(path.join(switchHome, '.cursor', 'skills', 'memory-vault')), 'Cursor skill removed');
    assert.ok(!fs.existsSync(path.join(switchHome, '.dsh', 'skills', 'memory-vault')), 'DSH skill removed');
    const claudeAfterUn = JSON.parse(fs.readFileSync(path.join(switchHome, '.claude.json'), 'utf8'));
    assert.equal(claudeAfterUn.theme, 'light');
    assert.ok(claudeAfterUn.mcpServers.otherClaude, 'Unrelated Claude MCP server preserved');
    assert.ok(!claudeAfterUn.mcpServers.memory_vault, 'AnchorDex MCP removed from ~/.claude.json');
    const tomlAfterUn = fs.readFileSync(codexToml, 'utf8');
    assert.ok(tomlAfterUn.includes('[mcp_servers.other_tool]'), 'Unrelated Codex MCP server preserved');
    assert.ok(!tomlAfterUn.includes('[mcp_servers.memory_vault]'), 'AnchorDex TOML block removed');
    assert.ok(fs.existsSync(keepCard), 'User vault data never deleted by --uninstall');

    // 12. Antigravity GENERIC transcript failure harvesting test
    const harvestConvDir = path.join(switchHome, '.gemini', 'antigravity', 'brain', 'conv-harvest-1', '.system_generated', 'logs');
    fs.mkdirSync(harvestConvDir, { recursive: true });
    const transcriptLines = [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>Run build script and check why tests fail</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }, { name: 'run_command' }] }),
      JSON.stringify({ type: 'GENERIC', content: 'Command exited with code 1. Missing env var FOO_BAR' }),
      JSON.stringify({ type: 'GENERIC', content: 'Command exited with code 1. Missing env var FOO_BAR' }),
    ];
    fs.writeFileSync(path.join(harvestConvDir, 'transcript_full.jsonl'), transcriptLines.join('\n') + '\n', 'utf8');
    const harvestJson = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-harvest.mjs'), '--days', '1', '--client', 'antigravity', '--json'], {
      cwd: REPO_ROOT, env: { ...switchEnv, MEMORY_VAULT_DIR: vaultB }, encoding: 'utf8', windowsHide: true,
    }));
    const hSess = harvestJson.sessions.find((s) => s.id === 'conv-harvest-1');
    assert.ok(hSess, 'Antigravity transcript_full.jsonl session harvested');
    assert.ok(hSess.failTurns >= 1, 'Antigravity GENERIC exit failures increment failTurns');
    assert.ok(hSess.repeatErrs >= 1, 'Antigravity repeated GENERIC failures captured in repeatErrs');

    // 13. Hook Stop partial-failure baseline retention & default conversationId fallback
    const hookStateDir = TEST_ENV.MEMORY_VAULT_STATE_DIR;
    const convPartial = 'partial-conv-1';
    runHook('scripts/hook-session-start.mjs', { conversationId: convPartial, hookEventName: 'SessionStart' });
    const partialCleanRel = '08-Mistakes/_partial-clean.md';
    const partialBadRel = '08-Mistakes/_partial-bad.md';
    const partialCleanAbs = path.join(VAULT, partialCleanRel.replace(/\//g, path.sep));
    const partialBadAbs = path.join(VAULT, partialBadRel.replace(/\//g, path.sep));
    fs.writeFileSync(partialCleanAbs, `---\nkind: mistake\ntitle: Partial Clean\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Testing partial stop baseline\n---\n\nClean body.\n`, 'utf8');
    fs.writeFileSync(partialBadAbs, `---\nkind: mistake\ntitle: Partial Bad\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\n---\n\nMissing applies_when.\n`, 'utf8');
    runHook('scripts/hook-post-tool.mjs', { conversationId: convPartial, toolCall: { name: 'write_file', args: { Path: partialCleanAbs } } });
    runHook('scripts/hook-post-tool.mjs', { conversationId: convPartial, toolCall: { name: 'write_file', args: { Path: partialBadAbs } } });
    const partialStop1 = runHook('scripts/hook-stop.mjs', { conversationId: convPartial, terminationReason: 'NO_TOOL_CALL', continuationActive: false });
    assert.equal(partialStop1.decision, 'continue', 'Stop blocks when 1 of 2 cards fails gate');
    assert.ok(partialStop1.reason.includes(partialBadRel));
    const basePartial = JSON.parse(fs.readFileSync(path.join(hookStateDir, `base-${convPartial}.json`), 'utf8'));
    assert.equal(basePartial.files[partialCleanRel], fs.statSync(partialCleanAbs).mtimeMs, 'Passing card mtimeMs saved even when another card fails');
    assert.equal(basePartial.files[partialBadRel], undefined, 'Failing card stays omitted from baseline for retry');
    fs.writeFileSync(partialBadAbs, `---\nkind: mistake\ntitle: Partial Fixed\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Testing partial stop retry fixed\n---\n\nFixed body.\n`, 'utf8');
    assert.deepEqual(runHook('scripts/hook-stop.mjs', { conversationId: convPartial, terminationReason: 'NO_TOOL_CALL', continuationActive: false }), {});
    fs.unlinkSync(partialCleanAbs);
    fs.unlinkSync(partialBadAbs);

    const baseDefaultFile = path.join(hookStateDir, 'base-default.json');
    try { fs.unlinkSync(baseDefaultFile); } catch {}
    runHook('scripts/hook-session-start.mjs', { hookEventName: 'SessionStart' });
    assert.ok(fs.existsSync(baseDefaultFile), 'SessionStart falls back to base-default.json when conversationId missing');
    const defRel = '08-Mistakes/_default-conv-card.md';
    const defAbs = path.join(VAULT, defRel.replace(/\//g, path.sep));
    fs.writeFileSync(defAbs, `---\nkind: mistake\ntitle: Default Conv\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Testing default convId\n---\n\nOk.\n`, 'utf8');
    runHook('scripts/hook-post-tool.mjs', { toolCall: { name: 'write_file', args: { Path: defAbs } } });
    assert.deepEqual(runHook('scripts/hook-stop.mjs', { terminationReason: 'NO_TOOL_CALL', continuationActive: false }), {});
    const baseDefaultAfter = JSON.parse(fs.readFileSync(baseDefaultFile, 'utf8'));
    assert.equal(baseDefaultAfter.files[defRel], fs.statSync(defAbs).mtimeMs, 'Stop updates base-default.json when conversationId missing');
    fs.unlinkSync(defAbs);

    // 14. CLI parameter resilience (--json --out, --top/--limit/--days invalid integer fallback)
    const auditOutFile = path.join(TMP_ROOT, 'audit-out.json');
    runScript('scripts/memory-audit.mjs', ['--json', '--out', auditOutFile, '--top', 'abc']);
    const auditOutJson = JSON.parse(fs.readFileSync(auditOutFile, 'utf8'));
    assert.ok(Number.isInteger(auditOutJson.scanned) && auditOutJson.scanned >= 2, 'audit --json --out writes valid JSON and ignores non-numeric --top');

    const verifyFallback = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-verify.mjs'), '--all', '--limit', 'abc', '--json'], {
      cwd: REPO_ROOT, env: { ...TEST_ENV, MEMORY_VAULT_DIR: vaultB }, encoding: 'utf8', windowsHide: true,
    }));
    assert.ok(Number.isInteger(verifyFallback.scanned) && verifyFallback.scanned >= 1, 'verify --limit abc falls back cleanly without NaN');
    const harvestFallback = JSON.parse(runScript('scripts/memory-harvest.mjs', ['--days', 'abc', '--json']));
    assert.equal(harvestFallback.days, 3, 'harvest --days abc falls back cleanly to default');

    // 15. memory-correct.mjs frontmatter creation on bare note & dynamic backtick wrapping
    const noFmRel = '08-Mistakes/_no-frontmatter.md';
    const supTargetRel = '08-Mistakes/_sup-target.md';
    fs.writeFileSync(path.join(VAULT, noFmRel.replace(/\//g, path.sep)), '# Legacy Note\n\nPlain markdown note without frontmatter.\n', 'utf8');
    fs.writeFileSync(path.join(VAULT, supTargetRel.replace(/\//g, path.sep)), `---\nkind: mistake\ntitle: Sup Target\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Replacement target\n---\n\nTarget.\n`, 'utf8');
    runScript('scripts/memory-correct.mjs', [noFmRel, '--supersede', supTargetRel, '--cmd', 'node -e "console.log(`ok`)"']);
    const correctedNoFm = fs.readFileSync(path.join(VAULT, noFmRel.replace(/\//g, path.sep)), 'utf8');
    assert.ok(correctedNoFm.startsWith('---\n'), 'memory-correct creates YAML frontmatter when missing');
    assert.ok(correctedNoFm.includes('status: superseded'), 'memory-correct sets status: superseded in created frontmatter');
    assert.ok(correctedNoFm.includes(`superseded_by: ${supTargetRel}`), 'memory-correct sets superseded_by in created frontmatter');
    assert.ok(correctedNoFm.includes('``node -e "console.log(`ok`)"``'), 'memory-correct wraps backtick command cleanly');
    fs.unlinkSync(path.join(VAULT, noFmRel.replace(/\//g, path.sep)));
    fs.unlinkSync(path.join(VAULT, supTargetRel.replace(/\//g, path.sep)));

    // 16. MCP server responds -32700 Parse error on malformed stdin NDJSON
    await new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-mcp-server.mjs')], {
        cwd: REPO_ROOT, env: TEST_ENV, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      let outBuf = '';
      const timer = setTimeout(() => { proc.kill(); reject(new Error('MCP malformed JSON test timeout')); }, 5000);
      proc.stdout.on('data', (chunk) => {
        outBuf += chunk.toString('utf8');
        const nl = outBuf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timer);
          try {
            const msg = JSON.parse(outBuf.slice(0, nl));
            assert.equal(msg.error?.code, -32700, 'Malformed NDJSON returns JSON-RPC -32700 Parse error');
            proc.stdin.end();
            proc.on('exit', resolve);
          } catch (e) {
            proc.kill();
            reject(e);
          }
        }
      });
      proc.stdin.write('{not-valid-json\n');
    });

    // 17. safeResolveRel boundary enforcement (leading slash + symlink escape) & parseCard inline comments
    process.env.MEMORY_VAULT_DIR = VAULT;
    const { safeResolveRel, parseCard: parseLibCard } = await import('../scripts/memory-lib.mjs');
    assert.throws(() => safeResolveRel('/etc/passwd', VAULT), 'safeResolveRel rejects leading /');
    const extTarget = path.join(TMP_ROOT, 'outside-symlink-target');
    fs.mkdirSync(extTarget, { recursive: true });
    fs.writeFileSync(path.join(extTarget, 'secret.md'), 'outside\n', 'utf8');
    const vaultSymlink = path.join(VAULT, '08-Mistakes', '_ext-symlink');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(extTarget, vaultSymlink, 'dir');
      symlinkCreated = true;
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    }
    if (symlinkCreated) {
      try {
        assert.throws(() => safeResolveRel('08-Mistakes/_ext-symlink/secret.md', VAULT), 'safeResolveRel rejects symlink escaping vault root');
      } finally {
        fs.unlinkSync(vaultSymlink);
      }
    }
    const parsedComments = parseLibCard('---\nstatus: approved # inline comment\ntitle: "keep # hash"\napplies_when: \'https://example.com#section\'\ntags: [alpha, beta] # trailing note\n---\n\nBody\n');
    assert.equal(parsedComments.fm.status, 'approved', 'parseCard strips unquoted inline comment');
    assert.equal(parsedComments.fm.title, 'keep # hash', 'parseCard preserves # inside double quotes');
    assert.equal(parsedComments.fm.applies_when, 'https://example.com#section', 'parseCard preserves # inside single-quoted URL');
    assert.deepEqual(parsedComments.fm.tags, ['alpha', 'beta'], 'parseCard strips inline comment after inline array');

    // 18. ci-check.mjs secret redaction without plaintext leak
    const ciProbe = path.join(TMP_ROOT, 'ci-probe');
    fs.mkdirSync(path.join(ciProbe, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(ciProbe, 'package.json'));
    fs.copyFileSync(path.join(REPO_ROOT, 'plugin.json'), path.join(ciProbe, 'plugin.json'));
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'ci-check.mjs'), path.join(ciProbe, 'scripts', 'ci-check.mjs'));
    const probeSecret = 'sk-' + 'ProbeSecret99887766';
    fs.writeFileSync(path.join(ciProbe, 'leak.txt'), `TOKEN=${probeSecret}\n`, 'utf8');
    let ciFailed = false;
    try {
      execFileSync(process.execPath, [path.join(ciProbe, 'scripts', 'ci-check.mjs')], { cwd: ciProbe, encoding: 'utf8', windowsHide: true });
    } catch (err) {
      ciFailed = true;
      const errOut = `${err.stdout || ''}\n${err.stderr || ''}`;
      assert.ok(errOut.includes('[redacted secret'), 'ci-check reports redacted marker');
      assert.ok(!errOut.includes('ProbeSecret99887766'), 'ci-check never prints plaintext secret');
    }
    assert.ok(ciFailed, 'ci-check exits non-zero when secret detected');

    // 19. install.mjs --uninstall directory guard & JSONC comment preservation
    const plainDir = path.join(TMP_ROOT, 'plain-unmanaged-dir');
    fs.mkdirSync(plainDir, { recursive: true });
    fs.writeFileSync(path.join(plainDir, 'keep.txt'), 'do not delete\n', 'utf8');
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--uninstall', '--target', 'skill', '--skill-dir', plainDir], {
      cwd: REPO_ROOT, env: switchEnv, encoding: 'utf8', windowsHide: true,
    });
    assert.ok(fs.existsSync(path.join(plainDir, 'keep.txt')), 'uninstall refuses deleting plain directory without AnchorDex signatures');

    const jsoncHome = path.join(TMP_ROOT, 'jsonc-home');
    const cursorDir = path.join(jsoncHome, '.cursor');
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(path.join(cursorDir, 'mcp.json'), '// user config\n{\n  /* existing server */\n  "mcpServers": {\n    "keepCursor": { "command": "echo", },\n  },\n}\n', 'utf8');
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'cursor', '--vault', vaultB], {
      cwd: REPO_ROOT, env: { ...process.env, HOME: jsoncHome, USERPROFILE: jsoncHome }, encoding: 'utf8', windowsHide: true,
    });
    const cursorUpdated = JSON.parse(fs.readFileSync(path.join(cursorDir, 'mcp.json'), 'utf8'));
    assert.ok(cursorUpdated.mcpServers.keepCursor, 'registerJsonMcp preserves existing MCP entry in JSONC config');
    assert.ok(cursorUpdated.mcpServers.memory_vault, 'registerJsonMcp adds memory_vault to JSONC config');

    // 20. memory-harvest.mjs sample redaction (secrets, emails, os.homedir prefix)
    const redactConvDir = path.join(switchHome, '.gemini', 'antigravity', 'brain', 'conv-redact-1', '.system_generated', 'logs');
    fs.mkdirSync(redactConvDir, { recursive: true });
    const fakeEmail = 'alice' + '@' + 'example.org';
    const fakeToken = 'sk-' + 'HarvestSecret55443322';
    const homeSamplePath = path.join(switchHome, 'demo-project', 'build.ps1');
    const redactLines = [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>Check ${fakeEmail} ${fakeToken}</USER_REQUEST>` }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `wrong, check ${homeSamplePath}` }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }, { name: 'run_command' }] }),
      JSON.stringify({ type: 'GENERIC', content: `Command exited with code 1. Failed ${fakeEmail} ${fakeToken}` }),
      JSON.stringify({ type: 'GENERIC', content: `Command exited with code 1. Failed ${fakeEmail} ${fakeToken}` }),
    ];
    fs.writeFileSync(path.join(redactConvDir, 'transcript_full.jsonl'), redactLines.join('\n') + '\n', 'utf8');
    const redactHarvest = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-harvest.mjs'), '--days', '1', '--client', 'antigravity', '--json'], {
      cwd: REPO_ROOT, env: { ...switchEnv, MEMORY_VAULT_DIR: vaultB }, encoding: 'utf8', windowsHide: true,
    }));
    const redactSess = redactHarvest.sessions.find((s) => s.id === 'conv-redact-1');
    assert.ok(redactSess, 'Redaction test session harvested');
    const serializedSess = JSON.stringify(redactSess);
    assert.ok(!serializedSess.includes('HarvestSecret55443322'), 'Harvest output redacts secret token');
    assert.ok(!serializedSess.includes(fakeEmail), 'Harvest output redacts email address');
    assert.ok(!serializedSess.includes(switchHome), 'Harvest output replaces os.homedir() prefix');
    assert.ok(serializedSess.includes('<redacted-secret>') && serializedSess.includes('<redacted-email>') && serializedSess.includes('~'), 'Harvest output inserts redaction placeholders');

    // 21. Security regressions: dangling/file symlinks, .state skip, root vault, auditCard superseded_by traversal, parseCard proto/empty FM
    const { walk: walkVault, auditCard: auditLibCard } = await import('../scripts/memory-lib.mjs');
    const fsRoot = path.parse(TMP_ROOT).root;
    const rootResolved = safeResolveRel('08-Mistakes/root-probe.md', fsRoot);
    assert.equal(rootResolved.norm, '08-Mistakes/root-probe.md', 'safeResolveRel works with filesystem root without double slash');
    assert.ok(!rootResolved.abs.includes(path.sep + path.sep), 'safeResolveRel root vault path has no double separator');

    const emptyFm = parseLibCard('---\n---\nEmpty FM body.\n');
    assert.ok(emptyFm.fm !== null && Object.getPrototypeOf(emptyFm.fm) === null, 'parseCard handles empty frontmatter with null-prototype object');
    assert.equal(emptyFm.body.trim(), 'Empty FM body.');

    const protoFm = parseLibCard('---\n__proto__: evil\nconstructor: evil\nprototype: evil\ntitle: SafeTitle\n---\nBody\n');
    assert.equal(protoFm.fm.title, 'SafeTitle');
    assert.equal(Object.getPrototypeOf(protoFm.fm), null);
    assert.equal(protoFm.fm.constructor, undefined, 'parseCard ignores constructor key');
    assert.equal(protoFm.fm.prototype, undefined, 'parseCard ignores prototype key');

    const outsideAuditFile = path.join(TMP_ROOT, 'outside-audit-probe.md');
    fs.writeFileSync(outsideAuditFile, 'outside secret\n', 'utf8');
    const travAudit1 = auditLibCard('08-Mistakes/trav1.md', '---\nstatus: superseded\nsuperseded_by: ../../etc/passwd\n---\nBody', Date.now(), { vault: VAULT });
    assert.ok(travAudit1.flags.some((f) => f.code === 'BROKEN_SUPERSEDE'), 'auditCard rejects ../../etc/passwd superseded_by');
    const travAudit2 = auditLibCard('08-Mistakes/trav2.md', '---\nstatus: superseded\nsuperseded_by: ../outside-audit-probe.md\n---\nBody', Date.now(), { vault: VAULT });
    assert.ok(travAudit2.flags.some((f) => f.code === 'BROKEN_SUPERSEDE'), 'auditCard refuses probing existing file outside vault via superseded_by');

    const stateHiddenDir = path.join(VAULT, '.state');
    fs.mkdirSync(stateHiddenDir, { recursive: true });
    fs.writeFileSync(path.join(stateHiddenDir, 'ignored.md'), '# ignored\n', 'utf8');
    assert.ok(!walkVault(VAULT, []).some((p) => p.includes('.state')), 'walk() skips .state directory');
    fs.rmSync(stateHiddenDir, { recursive: true, force: true });

    const danglingLink = path.join(VAULT, '08-Mistakes', '_dangling-link.md');
    const extMdLink = path.join(VAULT, '08-Mistakes', '_ext-md-link.md');
    let fileSymlinkOk = false;
    try {
      fs.symlinkSync(path.join(TMP_ROOT, 'does-not-exist-target.md'), danglingLink, 'file');
      fs.symlinkSync(outsideAuditFile, extMdLink, 'file');
      fileSymlinkOk = true;
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    }
    if (fileSymlinkOk) {
      try {
        assert.throws(() => safeResolveRel('08-Mistakes/_dangling-link.md', VAULT), 'safeResolveRel rejects dangling symlink');
        assert.throws(() => safeResolveRel('08-Mistakes/_ext-md-link.md', VAULT), 'safeResolveRel rejects external .md symlink');
        const walked = walkVault(VAULT, []);
        assert.ok(!walked.some((p) => p.endsWith('_dangling-link.md') || p.endsWith('_ext-md-link.md')), 'walk() skips symlinks');
      } finally {
        try { fs.unlinkSync(danglingLink); } catch {}
        try { fs.unlinkSync(extMdLink); } catch {}
      }
    }

    // 22. MCP prototype dispatch, NaN guards, backup traversal guard, batch -32600, resources/read -32602
    const mcpSecVault = path.join(TMP_ROOT, 'mcp-sec-vault');
    const mcpSecCache = path.join(TMP_ROOT, 'mcp-sec-cache');
    const mcpSecBackup = path.join(TMP_ROOT, 'mcp-sec-backups');
    const mcpSecEnv = { ...process.env, MEMORY_VAULT_DIR: mcpSecVault, MEMORY_VAULT_CACHE_DIR: mcpSecCache, MEMORY_VAULT_BACKUP_DIR: mcpSecBackup };
    const secMcp = new McpClient(mcpSecEnv);
    try {
      await secMcp.request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'sec-test', version: '1.0' } });
      secMcp.notify('notifications/initialized', {});

      for (const badTool of ['toString', 'constructor', 'valueOf', '__proto__']) {
        await assert.rejects(
          secMcp.request('tools/call', { name: badTool, arguments: {} }),
          (err) => JSON.parse(err.message).code === -32601,
          `tools/call "${badTool}" returns -32601 Unknown tool`,
        );
      }

      await assert.rejects(
        secMcp.request('resources/read', { uri: 'memory://card/../../etc/passwd' }),
        (err) => JSON.parse(err.message).code === -32602,
        'resources/read path traversal returns -32602 Invalid params',
      );

      // Batch array request returns -32600 Invalid Request
      const batchResp = await new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-mcp-server.mjs')], {
          cwd: REPO_ROOT, env: mcpSecEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        });
        let bOut = '';
        const t = setTimeout(() => { proc.kill(); reject(new Error('batch timeout')); }, 5000);
        proc.stdout.on('data', (c) => {
          bOut += c.toString('utf8');
          const nl = bOut.indexOf('\n');
          if (nl >= 0) {
            clearTimeout(t);
            proc.stdin.end();
            resolve(JSON.parse(bOut.slice(0, nl)));
          }
        });
        proc.stdin.write('[{"jsonrpc":"2.0","id":1,"method":"ping"}]\n');
      });
      assert.equal(batchResp.error?.code, -32600, 'JSON-RPC batch array returns -32600 Invalid Request');

      // NaN resilience for memory_index, memory_search, memory_harvest
      const idxNan = await secMcp.callTool('memory_index', { action: 'read', max_chars: 'abc' });
      assert.ok(idxNan.content.includes('Memory Vault Index'), 'memory_index max_chars="abc" falls back cleanly');
      const searchNan = await secMcp.callTool('memory_search', { query: 'Memory', limit: 'abc' });
      assert.ok(Array.isArray(searchNan.results), 'memory_search limit="abc" falls back cleanly');
      const harvestNan = await secMcp.callTool('memory_harvest', { days: 'abc', client: 'claude', limit: 'xyz' });
      assert.ok(Array.isArray(harvestNan.sessions), 'memory_harvest days/limit non-numeric falls back cleanly');

      // Backup directory traversal via crafted frontmatter created field
      const travCreatedRel = '08-Mistakes/_created-trav.md';
      const travCreatedAbs = path.join(mcpSecVault, travCreatedRel.replace(/\//g, path.sep));
      fs.writeFileSync(travCreatedAbs, '---\nkind: mistake\ntitle: Crafted Created\ntags: [sec]\nstatus: approved\ncreated: ../../escape-backup\nupdated: 2026-11-28\napplies_when: Testing backup path traversal resistance\n---\n\nOld body.\n', 'utf8');
      const owRes = await secMcp.callTool('memory_write', {
        rel: travCreatedRel,
        kind: 'mistake',
        title: 'Crafted Created',
        tags: ['sec'],
        applies_when: 'Testing backup path traversal resistance',
        body: 'Overwritten body (tested locally).',
        overwrite: true,
      });
      assert.ok(owRes.backupPath, 'overwrite creates backup');
      const relBackup = path.relative(path.resolve(mcpSecBackup), path.resolve(owRes.backupPath));
      assert.ok(!relBackup.startsWith('..') && !path.isAbsolute(relBackup), `backupPath stays inside BACKUP_ROOT: ${owRes.backupPath}`);
    } finally {
      await secMcp.close();
    }

    // 23. constructor tag IDF safety & poisoned cache.json rel sandbox
    const protoSearchVault = path.join(TMP_ROOT, 'proto-search-vault');
    const protoSearchCache = path.join(TMP_ROOT, 'proto-search-cache');
    fs.mkdirSync(path.join(protoSearchVault, '07-Tools'), { recursive: true });
    fs.mkdirSync(path.join(protoSearchVault, '00-System'), { recursive: true });
    fs.writeFileSync(path.join(protoSearchVault, '07-Tools', 'ctor-tag.md'), `---\nkind: tool\ntitle: Constructor Tag Probe\ntags: [constructor, toString, ctor-probe]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Testing prototype-named tags in IDF calculation\n---\n\nWorks cleanly.\n`, 'utf8');
    const protoEnv = { ...process.env, MEMORY_VAULT_DIR: protoSearchVault, MEMORY_VAULT_CACHE_DIR: protoSearchCache };
    delete protoEnv.MEMORY_VAULT_CACHE_FILE;
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-index.mjs'), '--write'], { cwd: REPO_ROOT, env: protoEnv, stdio: 'ignore', windowsHide: true });
    const ctorSearchOut = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-search.mjs'), 'constructor ctor-probe', '--json'], { cwd: REPO_ROOT, env: protoEnv, encoding: 'utf8', windowsHide: true }));
    assert.equal(ctorSearchOut.fromCache, true);
    assert.equal(ctorSearchOut.results[0].rel, '07-Tools/ctor-tag.md');
    assert.ok(Number.isFinite(ctorSearchOut.results[0].score), 'score remains finite with constructor tag');

    // Poison cache file with traversal rel -> must fall back to uncached scan
    const cacheFiles = fs.readdirSync(protoSearchCache).filter((n) => n.startsWith('memory-search-cache-'));
    assert.equal(cacheFiles.length, 1);
    const cacheFileAbs = path.join(protoSearchCache, cacheFiles[0]);
    const poisoned = JSON.parse(fs.readFileSync(cacheFileAbs, 'utf8'));
    poisoned.cards[0].rel = '../../outside.md';
    fs.writeFileSync(cacheFileAbs, JSON.stringify(poisoned), 'utf8');
    const afterPoisonOut = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-search.mjs'), 'constructor ctor-probe', '--json'], { cwd: REPO_ROOT, env: protoEnv, encoding: 'utf8', windowsHide: true }));
    assert.equal(afterPoisonOut.fromCache, false, 'Poisoned cache with ../ rel is rejected by safeResolveRel');
    assert.equal(afterPoisonOut.results[0].rel, '07-Tools/ctor-tag.md');

    // 24. installCodex TOML quote escaping & spliceCodexMcpBlock comment/multiline-array resilience
    const { tomlString, spliceCodexMcpBlock } = await import('../scripts/install.mjs');
    const trickyPath = 'C:\\dir\\with"quote\\bin\\server.mjs';
    const escapedToml = tomlString(trickyPath);
    assert.equal(JSON.parse(escapedToml), trickyPath, 'tomlString round-trips double quotes and backslashes cleanly');

    const complexToml = [
      '# [mcp_servers.memory_vault]',
      'model = "gpt-5"',
      '',
      '[mcp_servers.memory_vault]',
      'command = "node"',
      'args = [',
      '  "/old/path",',
      '  ["/nested-brackets-in-array"]',
      ']',
      '',
      '[mcp_servers.memory_vault.env]',
      'MEMORY_VAULT_CLIENT = "codex"',
      '# [mcp_servers.after_comment]',
      '',
      '[mcp_servers.other_tail]',
      'command = "echo"',
      '',
    ].join('\n');
    const newBlock = '[mcp_servers.memory_vault]\ncommand = "node"\nargs = ["/new/path"]\n\n[mcp_servers.memory_vault.env]\nMEMORY_VAULT_CLIENT = "codex"\n';
    const splicedComplex = spliceCodexMcpBlock(complexToml, newBlock);
    assert.equal(splicedComplex.found, true);
    assert.ok(splicedComplex.text.startsWith('# [mcp_servers.memory_vault]'), 'spliceCodexMcpBlock does not confuse commented header with real table');
    assert.ok(!splicedComplex.text.includes('/old/path') && !splicedComplex.text.includes('/nested-brackets-in-array'), 'spliceCodexMcpBlock replaces entire multiline array block without truncating');
    assert.ok(splicedComplex.text.includes('[mcp_servers.other_tail]'), 'spliceCodexMcpBlock preserves trailing tables');

    if (process.platform !== 'win32') {
      const qHome = path.join(TMP_ROOT, 'quote-home');
      const qVault = path.join(TMP_ROOT, 'vault-with-"quote');
      fs.mkdirSync(path.join(qHome, '.codex'), { recursive: true });
      execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target=codex', '--vault', qVault], {
        cwd: REPO_ROOT, env: { ...process.env, HOME: qHome }, encoding: 'utf8', windowsHide: true,
      });
      const qToml = fs.readFileSync(path.join(qHome, '.codex', 'config.toml'), 'utf8');
      assert.ok(qToml.includes(JSON.stringify(qVault)), 'installCodex escapes double quotes in vault path');
    }

    // 25. v1.0.0 GA: MCP 2025-11-25 negotiation, Tool Annotations, RWLock barrier, in-process search parity, Claude hooks & DEL escape
    assert.equal(tomlString('a\x7fb'), '"a\\u007fb"', 'tomlString escapes U+007F DEL control character');

    // 25a. Protocol negotiation (2025-11-25, fallback 2025-06-18, legacy 2024-11-05)
    for (const [reqVer, expVer] of [['2025-11-25', '2025-11-25'], ['2099-01-01', '2025-06-18'], ['2024-11-05', '2024-11-05']]) {
      const protoMcp = new McpClient(mcpSecEnv);
      try {
        const initRes = await protoMcp.request('initialize', { protocolVersion: reqVer, clientInfo: { name: 'proto-probe', version: '1.0' } });
        assert.equal(initRes.protocolVersion, expVer, `initialize(${reqVer}) -> ${expVer}`);
      } finally {
        await protoMcp.close();
      }
    }

    // 25b. Tool Annotations, RWLock concurrency/barrier, and in-process search parity
    const rwVault = path.join(TMP_ROOT, 'rw-vault');
    const rwCache = path.join(TMP_ROOT, 'rw-cache');
    const rwEnv = { ...process.env, MEMORY_VAULT_DIR: rwVault, MEMORY_VAULT_CACHE_DIR: rwCache, MEMORY_VAULT_BACKUP_DIR: path.join(TMP_ROOT, 'rw-bk') };
    delete rwEnv.MEMORY_VAULT_CACHE_FILE;
    const rwMcp = new McpClient(rwEnv);
    const rwNonJsonLines = [];
    rwMcp.proc.stdout.on('data', (chunk) => {
      for (const l of String(chunk).split('\n')) {
        const t = l.trim();
        if (!t) continue;
        try { JSON.parse(t); } catch { rwNonJsonLines.push(t); }
      }
    });
    try {
      await rwMcp.request('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'rw-test', version: '1.0' } });
      rwMcp.notify('notifications/initialized', {});

      const listRes = await rwMcp.request('tools/list');
      for (const tool of listRes.tools) {
        assert.ok(tool.annotations && typeof tool.annotations.title === 'string', `${tool.name} has annotations.title`);
        assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', `${tool.name} has boolean readOnlyHint`);
        assert.equal(typeof tool.annotations.destructiveHint, 'boolean', `${tool.name} has boolean destructiveHint`);
        assert.equal(typeof tool.annotations.idempotentHint, 'boolean', `${tool.name} has boolean idempotentHint`);
        assert.equal(tool.annotations.openWorldHint, false, `${tool.name} has openWorldHint: false`);
      }
      const toolByName = Object.fromEntries(listRes.tools.map((t) => [t.name, t.annotations]));
      assert.equal(toolByName.memory_search.readOnlyHint, true);
      assert.equal(toolByName.memory_read.readOnlyHint, true);
      assert.equal(toolByName.memory_verify.readOnlyHint, true);
      assert.equal(toolByName.memory_harvest.readOnlyHint, true);
      assert.equal(toolByName.memory_index.readOnlyHint, false);
      assert.equal(toolByName.memory_write.readOnlyHint, false);
      assert.equal(toolByName.memory_correct.readOnlyHint, false);

      // Cold-start index init first, then test RWLock barrier: pipelined write followed immediately by reads
      await rwMcp.callTool('memory_index', { action: 'read' });
      const writePromise = rwMcp.callTool('memory_write', {
        rel: '07-Tools/rwlock-probe.md',
        kind: 'tool',
        title: 'RWLock Barrier Probe RwLockToken_4821',
        tags: ['rwlock', 'concurrency', '中文测试'],
        applies_when: 'Testing RWLock write barrier and in-process search parity',
        not_when: 'Browser frontend CSS animation',
        body: 'Verified in-process search and RWLock barrier (tested locally).',
      });
      const readSearchPromise = rwMcp.callTool('memory_search', { query: 'RwLockToken_4821 中文测试', limit: 5 });
      const readCardPromise = rwMcp.callTool('memory_read', { rel: '07-Tools/rwlock-probe.md' });
      const [wrOut, srOut, rdOut] = await Promise.all([writePromise, readSearchPromise, readCardPromise]);
      assert.equal(wrOut.ok, true);
      assert.equal(srOut.results[0]?.rel, '07-Tools/rwlock-probe.md', 'Read search waits for write barrier and sees committed card');
      assert.ok(rdOut.content.includes('RwLockToken_4821'), 'Read card waits for write barrier and sees committed content');

      // Concurrent reads execute cleanly + in-process MCP search matches CLI search output
      const [c1, c2, nwMcp] = await Promise.all([
        rwMcp.callTool('memory_search', { query: 'RwLockToken_4821', limit: 5 }),
        rwMcp.callTool('memory_index', { action: 'read' }),
        rwMcp.callTool('memory_search', { query: 'Browser frontend CSS animation RwLockToken_4821', limit: 5 }),
      ]);
      assert.equal(c1.results[0].rel, '07-Tools/rwlock-probe.md');
      assert.ok(c2.content.includes('Memory Vault Index'));
      assert.equal(nwMcp.results[0].notWhenSuppressed, true, 'In-process MCP search preserves not_when suppression');

      const cliParity = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'memory-search.mjs'), 'RwLockToken_4821 中文测试', '--json'], {
        cwd: REPO_ROOT, env: rwEnv, encoding: 'utf8', windowsHide: true,
      }));
      assert.equal(srOut.results[0].rel, cliParity.results[0].rel);
      assert.equal(srOut.results[0].score, cliParity.results[0].score, 'In-process MCP search score matches CLI search exactly');
      assert.equal(rwNonJsonLines.length, 0, 'MCP stdout emits only valid JSON-RPC lines');
    } finally {
      await rwMcp.close();
    }

    // 25c. Cross-client Claude Code Hook payload compatibility & ~/.claude/settings.json idempotent install/uninstall
    const claudeHookConv = 'claude-sess-probe-1';
    const claudeStart = runHook('scripts/hook-session-start.mjs', { session_id: claudeHookConv, hook_event_name: 'SessionStart' });
    assert.equal(claudeStart.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.ok(claudeStart.hookSpecificOutput?.additionalContext?.includes('Memory Vault'), 'SessionStart emits Claude hookSpecificOutput');

    const claudePre = runHook('scripts/hook-pre-invocation.mjs', {
      session_id: claudeHookConv,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'PowerShell 5.1 .ps1 BOM encoding mojibake',
    });
    assert.equal(claudePre.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.ok(claudePre.hookSpecificOutput?.additionalContext?.includes('example-bom-encoding-trap'), 'UserPromptSubmit recalls card for Claude prompt payload');

    const claudeBadRel = '08-Mistakes/_claude-hook-bad.md';
    const claudeBadAbs = path.join(VAULT, claudeBadRel.replace(/\//g, path.sep));
    fs.writeFileSync(claudeBadAbs, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(`---\nkind: mistake\ntitle: Claude Hook Bad\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\n---\n\nMissing applies_when.\n`, 'utf8')]));
    assert.deepEqual(runHook('scripts/hook-post-tool.mjs', {
      session_id: claudeHookConv,
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: claudeBadAbs },
    }), {});
    assert.ok(fs.readFileSync(claudeBadAbs)[0] !== 0xEF, 'PostToolUse strips BOM for Claude tool_input.file_path');

    const claudeStopBlock = runHook('scripts/hook-stop.mjs', { session_id: claudeHookConv, hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(claudeStopBlock.decision, 'block', 'Stop hook returns decision="block" for Claude payload');
    assert.deepEqual(runHook('scripts/hook-stop.mjs', { session_id: claudeHookConv, hook_event_name: 'Stop', stop_hook_active: true }), {}, 'Stop hook respects stop_hook_active guard');
    fs.writeFileSync(claudeBadAbs, `---\nkind: mistake\ntitle: Claude Hook Fixed\ntags: [t]\nstatus: approved\ncreated: ${today}\nupdated: ${today}\napplies_when: Testing Claude Stop pass\n---\n\nFixed.\n`, 'utf8');
    assert.deepEqual(runHook('scripts/hook-stop.mjs', { session_id: claudeHookConv, hook_event_name: 'Stop', stop_hook_active: false }), {});
    fs.unlinkSync(claudeBadAbs);
    runScript('scripts/memory-index.mjs', ['--write']);

    // Verify install.mjs --target claude preserves existing user hooks, stays idempotent, and cleanly removes only AnchorDex hooks
    const claudeHooksHome = path.join(TMP_ROOT, 'claude-hooks-home');
    const claudeCfgDir = path.join(claudeHooksHome, '.claude');
    fs.mkdirSync(claudeCfgDir, { recursive: true });
    const claudeSettingsPath = path.join(claudeCfgDir, 'settings.json');
    fs.writeFileSync(claudeSettingsPath, JSON.stringify({
      permissions: { allow: ['Read'] },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pre' }] }],
        PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-post' }] }],
      },
    }, null, 2) + '\n', 'utf8');
    const claudeHooksEnv = { ...process.env, HOME: claudeHooksHome, USERPROFILE: claudeHooksHome, MEMORY_VAULT_CACHE_DIR: path.join(TMP_ROOT, 'claude-hooks-cache') };
    delete claudeHooksEnv.MEMORY_VAULT_DIR;
    delete claudeHooksEnv.MEMORY_VAULT_CACHE_FILE;
    delete claudeHooksEnv.CLAUDE_CONFIG_DIR;

    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'claude', '--vault', path.join(TMP_ROOT, 'claude-hooks-vault')], {
      cwd: REPO_ROOT, env: claudeHooksEnv, stdio: 'ignore', windowsHide: true,
    });
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', 'claude', '--vault', path.join(TMP_ROOT, 'claude-hooks-vault')], {
      cwd: REPO_ROOT, env: claudeHooksEnv, stdio: 'ignore', windowsHide: true,
    });
    const settingsAfterInst = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    assert.deepEqual(settingsAfterInst.permissions, { allow: ['Read'] });
    assert.equal(settingsAfterInst.hooks.PreToolUse.length, 1, 'User PreToolUse hook preserved');
    assert.equal(settingsAfterInst.hooks.PostToolUse.length, 2, 'Idempotent install adds 1 AnchorDex PostToolUse alongside user hook');
    assert.ok(settingsAfterInst.hooks.PostToolUse.some((g) => g.matcher.includes('Write|Edit|MultiEdit')), 'Claude PostToolUse matcher includes Write|Edit|MultiEdit');
    assert.equal(settingsAfterInst.hooks.UserPromptSubmit.length, 1, 'Claude UserPromptSubmit registered once');

    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--uninstall', '--target', 'claude'], {
      cwd: REPO_ROOT, env: claudeHooksEnv, stdio: 'ignore', windowsHide: true,
    });
    const settingsAfterUninst = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    assert.equal(settingsAfterUninst.hooks.PreToolUse.length, 1, 'User PreToolUse preserved after uninstall');
    assert.equal(settingsAfterUninst.hooks.PostToolUse.length, 1, 'User PostToolUse preserved after uninstall');
    assert.equal(settingsAfterUninst.hooks.SessionStart, undefined, 'AnchorDex SessionStart removed');
    assert.equal(settingsAfterUninst.hooks.UserPromptSubmit, undefined, 'AnchorDex UserPromptSubmit removed');
    assert.equal(settingsAfterUninst.hooks.Stop, undefined, 'AnchorDex Stop removed');

    // Verify unified CLI dispatcher (npx anchordex) and package.json bin targets
    const pkgMeta = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.ok(pkgMeta.bin && pkgMeta.bin.anchordex, 'package.json defines primary anchordex bin for npx');
    for (const [binName, relTarget] of Object.entries(pkgMeta.bin)) {
      const binAbs = path.join(REPO_ROOT, relTarget);
      assert.ok(fs.existsSync(binAbs), `bin target ${binName} exists: ${relTarget}`);
    }
    const cliHelp = runScript('scripts/cli.mjs', ['--help']);
    assert.ok(cliHelp.includes('npx anchordex install'), 'cli --help prints npx anchordex usage');
    const cliVer = runScript('scripts/cli.mjs', ['--version']).trim();
    assert.equal(cliVer, pkgMeta.version, 'cli --version matches package.json version');
    const cliStatus = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'cli.mjs'), 'status'], {
      cwd: REPO_ROOT, env: claudeHooksEnv, encoding: 'utf8', windowsHide: true,
    });
    assert.ok(cliStatus.includes('AnchorDex Status'), 'cli status dispatches to install.mjs --status');

    console.log('ALL TEST SUITE CHECKS PASSED ✓');
  } finally {
    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});
