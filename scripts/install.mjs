#!/usr/bin/env node
// install.mjs — Zero-dependency cross-agent installer, uninstaller & diagnostics for AnchorDex
// Supports: antigravity, codex, claude, cursor, dsh, skill, auto, all, --uninstall, and --status
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic, scanVault, isMainModule, safeResolveRel } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const HOME = os.homedir();
const MAX_BACKUPS = 3;

const argv = process.argv.slice(2);
function printHelp() {
  console.log(`Usage: node scripts/install.mjs [--target antigravity|codex|claude|cursor|dsh|skill|auto|all] [--vault <dir>] [--skill-dir <dir>] [--uninstall] [--dry-run] [--no-mcp] [--no-hooks] [--with-hooks] [--status]

Options:
  --target      Target agent framework (default: antigravity; use "auto" to target detected clients)
  --vault       Memory vault root directory (default: ~/.memory-vault)
  --skill-dir   Custom target directory when --target skill is used
  --uninstall   Remove AnchorDex skill/plugin, hooks, & MCP entries without deleting the vault data
  --no-mcp      Install skill & scripts only without modifying MCP config files
  --no-hooks    Skip registering lifecycle hooks in client config files (e.g. ~/.claude/settings.json)
  --with-hooks  Explicitly enable client lifecycle hooks (default when supported)
  --dry-run     Print planned actions without writing or deleting files
  --status      Read-only cross-client installation & vault alignment report`);
}

const options = isMainModule(import.meta.url) ? parseArgs({
  args: argv,
  options: {
    target: { type: 'string' }, vault: { type: 'string' }, 'skill-dir': { type: 'string' },
    help: { type: 'boolean', short: 'h' }, status: { type: 'boolean' },
    'dry-run': { type: 'boolean' }, uninstall: { type: 'boolean' },
    'no-mcp': { type: 'boolean' }, 'no-hooks': { type: 'boolean' }, 'with-hooks': { type: 'boolean' },
  },
}).values : {};
const TARGET = (options.target ?? 'antigravity').toLowerCase();
const DRY = options['dry-run'];
const NO_MCP = options['no-mcp'];
const NO_HOOKS = options['no-hooks'];
const STATUS = options.status;
const UNINSTALL = options.uninstall;
const RAW_VAULT = options.vault;
const CUSTOM_SKILL_DIR = options['skill-dir'];

function resolveHome(p) {
  if (!p) return '';
  if (p === '~') return HOME;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(HOME, p.slice(2));
  return path.resolve(p);
}

let VAULT_DIR = resolveHome(RAW_VAULT || process.env.MEMORY_VAULT_DIR || path.join(HOME, '.memory-vault'));
const normCmp = (p) => ((process.platform === 'win32' || process.platform === 'darwin') ? path.resolve(p).toLowerCase() : path.resolve(p));

const manifestName = '.anchordex-files.json';
const copied = new Set();
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function overlaps(a, b) {
  const first = normCmp(a), second = normCmp(b);
  return path.parse(first).root === first || path.parse(second).root === second ||
    first === second || first.startsWith(second + path.sep) || second.startsWith(first + path.sep);
}

function saveManifest(dir) {
  if (DRY) return;
  const file = path.join(dir, manifestName);
  const old = readJsonSafe(file);
  const files = Object.assign(Object.create(null), old?.files || {});
  for (const dst of copied) {
    if (!dst.startsWith(dir + path.sep)) continue;
    files[path.relative(dir, dst).split(path.sep).join('/')] = digest(dst);
  }
  writeFileAtomic(file, JSON.stringify({ owner: 'anchordex', files }, null, 2) + '\n');
}

function copyDirSync(src, dst) {
  if (DRY) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    if (e.name === '.git' || e.name === '.state' || e.name === 'node_modules') continue;
    const sp = path.join(src, e.name);
    const dp = path.join(dst, e.name);
    if (e.isDirectory()) copyDirSync(sp, dp);
    else if (e.isFile()) copyFileSafe(sp, dp);
  }
}

function copyFileSafe(src, dst) {
  if (DRY) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  copied.add(dst);
}

function removeDirSafe(dirPath, label) {
  if (!fs.existsSync(dirPath)) return;
  const abs = path.resolve(dirPath);
  const root = path.parse(abs).root;
  if (normCmp(abs) === normCmp(root) || normCmp(abs) === normCmp(HOME)) {
    console.log(`[${label}] Skipping ${dirPath}: refuses to remove filesystem root or HOME.`);
    return;
  }
  const file = path.join(abs, manifestName);
  const manifest = readJsonSafe(file);
  const vault = readPluginConfigVault(abs) || VAULT_DIR;
  if (overlaps(abs, vault) || overlaps(abs, VAULT_DIR)) {
    console.log(`[${label}] Skipping installation overlapping Vault: ${abs}`);
    return;
  }
  if (manifest?.owner !== 'anchordex' || !manifest.files) {
    console.log(`[${label}] No AnchorDex file manifest, leaving ${abs} intact.`);
    return;
  }
  console.log(`[${label}] Removing managed files in ${abs}`);
  if (DRY) return;
  const realRoot = fs.realpathSync(abs);
  const parents = new Set([realRoot]);
  for (const [rel, hash] of Object.entries(manifest.files)) {
    const dst = safeResolveRel(rel, abs).abs;
    if (!fs.existsSync(dst)) continue;
    if (!fs.statSync(dst).isFile() || digest(dst) !== hash) {
      console.log(`[${label}] Retaining modified file: ${rel}`);
      continue;
    }
    fs.unlinkSync(dst);
    for (let d = path.dirname(dst); d !== realRoot && d !== path.dirname(d); d = path.dirname(d)) {
      parents.add(d);
    }
  }
  fs.unlinkSync(file);
  for (const dir of [...parents].sort((a, b) => b.length - a.length)) {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }
}

function writeTextBackedUp(dst, content) {
  if (DRY) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst)) {
    let existing = '';
    try { existing = fs.readFileSync(dst, 'utf8'); } catch {}
    if (existing === content) return;
    const dir = path.dirname(dst);
    const prefix = path.basename(dst) + '.bak-';
    let baks = [];
    try {
      baks = fs.readdirSync(dir)
        .filter((n) => n.startsWith(prefix))
        .sort()
        .reverse();
    } catch {}
    while (baks.length >= MAX_BACKUPS) {
      const old = baks.pop();
      try { fs.unlinkSync(path.join(dir, old)); } catch {}
    }
    let bakPath = path.join(dir, `${prefix}${Date.now()}`);
    if (fs.existsSync(bakPath)) bakPath += `-${process.pid}`;
    fs.copyFileSync(dst, bakPath);
  }
  writeFileAtomic(dst, content);
}

function writeJsonSafe(dst, obj) {
  writeTextBackedUp(dst, JSON.stringify(obj, null, 2) + '\n');
}

function syncPluginConfig(destDir) {
  const cfgPath = path.join(destDir, 'plugin-config.json');
  if (DRY) return;
  writeFileAtomic(cfgPath, JSON.stringify({ vaultDir: VAULT_DIR }, null, 2) + '\n');
  copied.add(cfgPath);
}

function stripJsoncCommentsAndTrailingCommas(raw) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  // Remove trailing commas before } or ] outside strings
  let cleaned = '';
  inStr = false;
  esc = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      cleaned += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cleaned += ch;
    } else if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
      cleaned += ch;
    } else {
      cleaned += ch;
    }
  }
  return cleaned;
}

function readJsonSafe(filePath, { throwOnCorrupt = false } = {}) {
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    console.error(`[install] Failed to read JSON config ${filePath}: ${err?.message || err}`);
    if (throwOnCorrupt) throw err;
    return null;
  }
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(stripJsoncCommentsAndTrailingCommas(raw));
    } catch (parseErr) {
      const msg = `[install] Corrupted JSON config in ${filePath}: ${parseErr?.message || parseErr}`;
      console.error(msg);
      if (throwOnCorrupt) throw new Error(msg);
      return null;
    }
  }
}

function readPluginConfigVault(dir) {
  const cfg = readJsonSafe(path.join(dir, 'plugin-config.json'));
  return cfg && typeof cfg.vaultDir === 'string' && cfg.vaultDir.trim() ? resolveHome(cfg.vaultDir) : '';
}

function getClaudeBaseDir() {
  return process.env.CLAUDE_CONFIG_DIR ? resolveHome(process.env.CLAUDE_CONFIG_DIR) : '';
}

function getClaudeMcpPath() {
  const base = getClaudeBaseDir();
  return base ? path.join(base, '.claude.json') : path.join(HOME, '.claude.json');
}

function getClaudeSettingsPath() {
  const base = getClaudeBaseDir() || path.join(HOME, '.claude');
  return path.join(base, 'settings.json');
}

const ANCHORDEX_HOOK_CMD_RE = /memory-vault[\\/]scripts[\\/]hook-(?:session-start|pre-invocation|post-tool|stop)\.mjs/;

function isAnchorDexHookEntry(h) {
  return Boolean(h && typeof h.command === 'string' && ANCHORDEX_HOOK_CMD_RE.test(h.command));
}

function hasAnchorDexClaudeHooks(settingsObj) {
  const hooks = settingsObj?.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (isAnchorDexHookEntry(g)) return true;
      if (Array.isArray(g?.hooks) && g.hooks.some(isAnchorDexHookEntry)) return true;
    }
  }
  return false;
}

function stripAnchorDexClaudeHooks(settingsObj) {
  if (!settingsObj || typeof settingsObj !== 'object' || !settingsObj.hooks || typeof settingsObj.hooks !== 'object') {
    return false;
  }
  let changed = false;
  for (const [ev, groups] of Object.entries(settingsObj.hooks)) {
    if (!Array.isArray(groups)) continue;
    const nextGroups = [];
    for (const g of groups) {
      if (!g || typeof g !== 'object') { nextGroups.push(g); continue; }
      if (isAnchorDexHookEntry(g)) { changed = true; continue; }
      if (Array.isArray(g.hooks)) {
        const filtered = g.hooks.filter((h) => !isAnchorDexHookEntry(h));
        if (filtered.length !== g.hooks.length) changed = true;
        if (filtered.length > 0) nextGroups.push({ ...g, hooks: filtered });
      } else {
        nextGroups.push(g);
      }
    }
    if (nextGroups.length > 0) settingsObj.hooks[ev] = nextGroups;
    else delete settingsObj.hooks[ev];
  }
  if (Object.keys(settingsObj.hooks).length === 0) delete settingsObj.hooks;
  return changed;
}

function detectClients() {
  const found = [];
  const claudeBase = getClaudeBaseDir() || path.join(HOME, '.claude');
  if (fs.existsSync(path.join(HOME, '.gemini'))) found.push('antigravity');
  if (fs.existsSync(path.join(HOME, '.codex'))) found.push('codex');
  if (fs.existsSync(claudeBase) || fs.existsSync(getClaudeMcpPath())) found.push('claude');
  if (fs.existsSync(path.join(HOME, '.cursor'))) found.push('cursor');
  if (fs.existsSync(path.join(HOME, '.dsh'))) found.push('dsh');
  return found;
}

function scanTomlLines(rawToml) {
  const lines = String(rawToml || '').split(/\r?\n/);
  const result = [];
  let multilineQuote = '';
  let bracketDepth = 0;

  for (const line of lines) {
    let tableHeader = null;
    if (!multilineQuote && bracketDepth === 0) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        let noComment = '';
        let q = '';
        let esc = false;
        for (let i = 0; i < trimmed.length; i++) {
          const ch = trimmed[i];
          if (q) {
            noComment += ch;
            if (esc) esc = false;
            else if (ch === '\\' && q === '"') esc = true;
            else if (ch === q) q = '';
          } else if (ch === '"' || ch === "'") {
            q = ch;
            noComment += ch;
          } else if (ch === '#') {
            break;
          } else {
            noComment += ch;
          }
        }
        const hdrClean = noComment.trim();
        if (hdrClean.startsWith('[') && hdrClean.endsWith(']')) {
          // Any table starts a new section, even with "=" or brackets in quoted keys.
          // Canonicalize only the two headers we own. A quoted dot is not a separator.
          const match = hdrClean.match(/^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:memory_vault|"memory_vault"|'memory_vault')\s*(\.\s*(?:env|"env"|'env'))?\s*\]$/);
          tableHeader = match ? 'mcp_servers.memory_vault' + (match[1] ? '.env' : '') : hdrClean;
        }
      }
    }

    result.push({ line, tableHeader });

    let i = 0;
    let inlineQuote = '';
    let esc = false;
    while (i < line.length) {
      if (multilineQuote) {
        if (multilineQuote === '"""') {
          if (esc) { esc = false; i++; continue; }
          if (line[i] === '\\') { esc = true; i++; continue; }
          if (line.startsWith('"""', i)) { multilineQuote = ''; i += 3; continue; }
          i++;
        } else {
          if (line.startsWith("'''", i)) { multilineQuote = ''; i += 3; continue; }
          i++;
        }
        continue;
      }
      if (inlineQuote) {
        if (inlineQuote === '"' && esc) { esc = false; i++; continue; }
        if (inlineQuote === '"' && line[i] === '\\') { esc = true; i++; continue; }
        if (line[i] === inlineQuote) { inlineQuote = ''; i++; continue; }
        i++;
        continue;
      }
      const ch = line[i];
      if (ch === '#') break;
      if (line.startsWith('"""', i)) { multilineQuote = '"""'; i += 3; continue; }
      if (line.startsWith("'''", i)) { multilineQuote = "'''"; i += 3; continue; }
      if (ch === '"' || ch === "'") { inlineQuote = ch; i++; continue; }
      if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      i++;
    }
  }
  return result;
}

function inspectCodexMcp(cfgPath) {
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const scanned = scanTomlLines(raw);
    const hasServer = scanned.some((x) => x.tableHeader === 'mcp_servers.memory_vault');
    if (!hasServer) return { registered: false, vaultDir: '' };
    const envStart = scanned.findIndex((x) => x.tableHeader === 'mcp_servers.memory_vault.env');
    if (envStart < 0) return { registered: true, vaultDir: '' };
    const envLines = [];
    for (let i = envStart + 1; i < scanned.length; i++) {
      if (scanned[i].tableHeader !== null) break;
      envLines.push(scanned[i].line);
    }
    const envBlock = envLines.join('\n');
    const m = envBlock.match(/^\s*MEMORY_VAULT_DIR\s*=\s*("(?:[^"\\]|\\.)*")/m);
    let vaultDir = '';
    if (m) {
      try { vaultDir = resolveHome(JSON.parse(m[1])); }
      catch { vaultDir = resolveHome(m[1].slice(1, -1).replace(/\\\\/g, '\\')); }
    }
    return { registered: true, vaultDir };
  } catch {
    return { registered: false, vaultDir: '' };
  }
}

function spliceCodexMcpBlock(rawToml, replacementBlock = '', { requireOwned = false } = {}) {
  const scanned = scanTomlLines(rawToml);
  const start = scanned.findIndex((x) => x.tableHeader === 'mcp_servers.memory_vault');
  if (start < 0) {
    if (scanned.some(row => row.tableHeader === 'mcp_servers.memory_vault.env')) {
      throw new Error('Orphan Codex MCP environment table. Existing config was not changed.');
    }
    if (!replacementBlock) return { found: false, text: rawToml };
    const trimmed = String(rawToml || '').replace(/\s+$/, '');
    const joined = trimmed ? `${trimmed}\n\n${replacementBlock.trimStart()}` : replacementBlock.trimStart();
    return { found: false, text: joined };
  }
  let end = scanned.length;
  for (let i = start + 1; i < scanned.length; i++) {
    const hdr = scanned[i].tableHeader;
    if (hdr !== null && hdr !== 'mcp_servers.memory_vault.env') {
      end = i;
      break;
    }
  }
  const lines = scanned.map((x) => x.line);
  if (scanned.some((row, i) => (i < start || i >= end) &&
    ['mcp_servers.memory_vault', 'mcp_servers.memory_vault.env'].includes(row.tableHeader))) {
    throw new Error('Ambiguous Codex MCP tables. Existing config was not changed.');
  }
  if (requireOwned && !lines.slice(start, end).some(line =>
    /^\s*args\s*=\s*\[\s*"[^\r\n]*memory-mcp-server\.mjs"\s*\]/.test(line))) {
    throw new Error('Unrecognized Codex memory_vault registration. Existing config was not changed.');
  }
  const before = lines.slice(0, start);
  while (before.length && before[before.length - 1].trim() === '') before.pop();
  const after = lines.slice(end);
  while (after.length && after[0].trim() === '') after.shift();

  const parts = [];
  if (before.length) parts.push(before.join('\n'));
  if (replacementBlock.trim()) parts.push(replacementBlock.trim());
  if (after.length) parts.push(after.join('\n').replace(/\n+$/, ''));
  const text = parts.length ? parts.join('\n\n') + '\n' : '';
  return { found: true, text };
}

function printStatus() {
  const defaultVault = path.join(HOME, '.memory-vault');
  const agyDir = path.join(HOME, '.gemini', 'config', 'plugins', 'memory-vault');
  const codexDir = path.join(HOME, '.codex', 'skills', 'memory-vault');
  const claudeBase = getClaudeBaseDir() || path.join(HOME, '.claude');
  const claudeDir = path.join(claudeBase, 'skills', 'memory-vault');
  const claudeMcpFile = getClaudeMcpPath();
  const cursorDir = path.join(HOME, '.cursor', 'skills', 'memory-vault');
  const dshDir = path.join(HOME, '.dsh', 'skills', 'memory-vault');

  const clients = [];

  {
    const skillOk = fs.existsSync(path.join(agyDir, 'skills', 'memory-vault', 'SKILL.md'));
    const hooksOk = fs.existsSync(path.join(agyDir, 'hooks.json'));
    const mcp = readJsonSafe(path.join(agyDir, 'mcp_config.json'));
    const srv = mcp?.mcpServers?.['memory-vault'] || mcp?.mcpServers?.memory_vault;
    const mcpVault = srv?.env?.MEMORY_VAULT_DIR ? resolveHome(srv.env.MEMORY_VAULT_DIR) : '';
    const cfgVault = readPluginConfigVault(agyDir);
    clients.push({ name: 'Antigravity', skillOk, mcpState: srv ? 'registered' : 'not registered', hooksState: hooksOk ? 'yes' : 'no', mcpVault, cfgVault });
  }
  {
    const skillOk = fs.existsSync(path.join(claudeDir, 'SKILL.md'));
    const settings = readJsonSafe(getClaudeSettingsPath());
    const hooksOk = hasAnchorDexClaudeHooks(settings);
    const mcp = readJsonSafe(claudeMcpFile);
    const srv = mcp?.mcpServers?.memory_vault || mcp?.mcpServers?.['memory-vault'];
    const mcpVault = srv?.env?.MEMORY_VAULT_DIR ? resolveHome(srv.env.MEMORY_VAULT_DIR) : '';
    const cfgVault = readPluginConfigVault(claudeDir);
    clients.push({ name: 'Claude Code', skillOk, mcpState: srv ? 'registered' : 'not registered', hooksState: hooksOk ? 'yes' : 'no', mcpVault, cfgVault });
  }
  {
    const skillOk = fs.existsSync(path.join(codexDir, 'SKILL.md'));
    const cInfo = inspectCodexMcp(path.join(HOME, '.codex', 'config.toml'));
    const cfgVault = readPluginConfigVault(codexDir);
    clients.push({ name: 'Codex CLI', skillOk, mcpState: cInfo.registered ? 'registered' : 'not registered', hooksState: 'N/A (Skill+MCP)', mcpVault: cInfo.vaultDir, cfgVault });
  }
  {
    const skillOk = fs.existsSync(path.join(cursorDir, 'SKILL.md'));
    const mcp = readJsonSafe(path.join(HOME, '.cursor', 'mcp.json'));
    const srv = mcp?.mcpServers?.memory_vault || mcp?.mcpServers?.['memory-vault'];
    const mcpVault = srv?.env?.MEMORY_VAULT_DIR ? resolveHome(srv.env.MEMORY_VAULT_DIR) : '';
    const cfgVault = readPluginConfigVault(cursorDir);
    clients.push({ name: 'Cursor', skillOk, mcpState: srv ? 'registered' : 'not registered', hooksState: 'N/A (Skill+MCP)', mcpVault, cfgVault });
  }
  {
    const skillOk = fs.existsSync(path.join(dshDir, 'SKILL.md'));
    const cfgVault = readPluginConfigVault(dshDir);
    clients.push({ name: 'DSH', skillOk, mcpState: 'N/A (CLI/Skill)', hooksState: 'N/A (CLI/Skill)', mcpVault: '', cfgVault });
  }

  const installedVaults = [];
  for (const c of clients) {
    const installed = c.skillOk || c.mcpState === 'registered';
    c.installed = installed;
    c.splitBrain = Boolean(c.mcpVault && c.cfgVault && normCmp(c.mcpVault) !== normCmp(c.cfgVault));
    c.resolvedVault = c.mcpVault || c.cfgVault || defaultVault;
    if (installed) installedVaults.push(c.resolvedVault);
  }

  const refVault = RAW_VAULT || process.env.MEMORY_VAULT_DIR
    ? VAULT_DIR
    : (installedVaults[0] || defaultVault);
  const idxExists = fs.existsSync(path.join(refVault, '00-System', 'INDEX.md'));
  let activeCount = 0;
  let retiredCount = 0;
  if (fs.existsSync(refVault)) {
    const scanned = scanVault({ vault: refVault });
    activeCount = scanned.cards.filter((c) => !c.isRetired).length;
    retiredCount = scanned.cards.filter((c) => c.isRetired).length;
  }

  console.log('=== AnchorDex Status (read-only) ===');
  console.log(`Vault: ${refVault} (exists=${fs.existsSync(refVault)}, INDEX.md=${idxExists ? 'yes' : 'no'}, active=${activeCount}, retired=${retiredCount})`);
  console.log('');
  let hasMismatch = false;
  for (const c of clients) {
    if (!c.installed) {
      console.log(`- ${c.name}: not installed`);
      continue;
    }
    const mismatch = c.splitBrain || normCmp(c.resolvedVault) !== normCmp(refVault);
    if (mismatch) hasMismatch = true;
    const warnTag = c.splitBrain
      ? ` [MISMATCH: MCP=${c.mcpVault} vs CLI=${c.cfgVault}]`
      : (mismatch ? ` [MISMATCH: expected ${refVault}]` : '');
    console.log(`- ${c.name}: skill=${c.skillOk ? 'yes' : 'no'}, mcp=${c.mcpState}, hooks=${c.hooksState}, vault=${c.resolvedVault}${warnTag}`);
  }
  if (hasMismatch) {
    console.log('\nWarning: Vault path mismatch detected across clients. Re-run install.mjs with a unified --vault <dir>.');
  }
}

function initVaultSkeleton() {
  const tplRoot = path.join(REPO_ROOT, 'templates', 'vault');
  if (!fs.existsSync(tplRoot)) return;
  const walkTpl = (src, dst) => {
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const sp = path.join(src, e.name);
      const dp = path.join(dst, e.name === 'gitignore.template' ? '.gitignore' : e.name);
      if (e.isDirectory()) {
        if (!DRY) fs.mkdirSync(dp, { recursive: true });
        walkTpl(sp, dp);
      } else if (e.isFile() && !fs.existsSync(dp)) {
        copyFileSafe(sp, dp);
      }
    }
  };
  console.log(`[vault] Initializing missing skeleton files in ${VAULT_DIR}`);
  walkTpl(tplRoot, VAULT_DIR);

  const idxScript = path.join(REPO_ROOT, 'scripts', 'memory-index.mjs');
  if (!DRY) {
    execFileSync(process.execPath, [idxScript, '--init', '--write'], {
      env: { ...process.env, MEMORY_VAULT_DIR: VAULT_DIR },
      stdio: 'inherit',
    });
  }
}

function buildMcpEntry(mcpScriptPath, clientName) {
  const env = { MEMORY_VAULT_CLIENT: clientName };
  env.MEMORY_VAULT_DIR = VAULT_DIR;
  return {
    command: process.execPath,
    args: [mcpScriptPath],
    env,
  };
}

function installSkillBundle(destDir) {
  console.log(`[skill] Installing skill bundle -> ${destDir}`);
  copyFileSafe(path.join(REPO_ROOT, 'SKILL.md'), path.join(destDir, 'SKILL.md'));
  copyDirSync(path.join(REPO_ROOT, 'scripts'), path.join(destDir, 'scripts'));
  if (fs.existsSync(path.join(REPO_ROOT, 'references'))) {
    copyDirSync(path.join(REPO_ROOT, 'references'), path.join(destDir, 'references'));
  }
  copyDirSync(path.join(REPO_ROOT, 'templates'), path.join(destDir, 'templates'));
  copyFileSafe(path.join(REPO_ROOT, 'package.json'), path.join(destDir, 'package.json'));
  syncPluginConfig(destDir);
  saveManifest(destDir);
}

// Note: On Windows cmd.exe / CreateProcess, double quotes protect spaces,
// though literal "%" characters in paths remain subject to cmd.exe env expansion.
function quoteCmdArg(p) {
  const s = String(p).replace(/^["']|["']$/g, '');
  if (process.platform === 'win32') return `"${s.replace(/"/g, '\\"')}"`;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function installAntigravity() {
  const dest = path.join(HOME, '.gemini', 'config', 'plugins', 'memory-vault');
  console.log(`[antigravity] Installing plugin -> ${dest}`);
  copyFileSafe(path.join(REPO_ROOT, 'plugin.json'), path.join(dest, 'plugin.json'));
  copyDirSync(path.join(REPO_ROOT, 'assets'), path.join(dest, 'assets'));
  copyDirSync(path.join(REPO_ROOT, 'rules'), path.join(dest, 'rules'));
  copyDirSync(path.join(REPO_ROOT, 'scripts'), path.join(dest, 'scripts'));
  copyFileSafe(path.join(REPO_ROOT, 'SKILL.md'), path.join(dest, 'skills', 'memory-vault', 'SKILL.md'));
  if (fs.existsSync(path.join(REPO_ROOT, 'references'))) {
    copyDirSync(path.join(REPO_ROOT, 'references'), path.join(dest, 'skills', 'memory-vault', 'references'));
  }
  copyFileSafe(path.join(REPO_ROOT, 'package.json'), path.join(dest, 'package.json'));

  if (!NO_HOOKS) {
    const hooksObj = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
    const nodeExe = quoteCmdArg(process.execPath);
    const patchCmd = (c) => {
      const withScript = String(c).replace(/(["']?)\.\/(scripts\/[^\s"']+)\1/g, (_, _q, rel) =>
        quoteCmdArg(path.join(dest, rel.replace(/\//g, path.sep))),
      );
      return withScript.replace(/^(["']?)node\1\s+/, `${nodeExe} `);
    };
    for (const entry of Object.values(hooksObj)) {
      for (const arr of Object.values(entry)) {
        if (!Array.isArray(arr)) continue;
        for (const h of arr) {
          if (h.command) h.command = patchCmd(h.command);
          if (Array.isArray(h.hooks)) for (const ih of h.hooks) if (ih.command) ih.command = patchCmd(ih.command);
        }
      }
    }
    copied.add(path.join(dest, 'hooks.json'));
    if (!DRY) writeFileAtomic(path.join(dest, 'hooks.json'), JSON.stringify(hooksObj, null, 2) + '\n');
  }
  syncPluginConfig(dest);

  if (!NO_MCP) {
    // Antigravity plugin convention uses hyphenated "memory-vault" (aligned with mcp_config.json.template & SKILL.md);
    // Claude Code, Cursor, and Codex use underscore "memory_vault".
    const mcpCfg = {
      mcpServers: {
        'memory-vault': buildMcpEntry(path.join(dest, 'scripts', 'memory-mcp-server.mjs'), 'antigravity'),
      },
    };
    writeJsonSafe(path.join(dest, 'mcp_config.json'), mcpCfg);
    copied.add(path.join(dest, 'mcp_config.json'));
  }
  saveManifest(dest);
}

function registerJsonMcp(mcpPath, skillDir, clientName, label) {
  let cur = readJsonSafe(mcpPath, { throwOnCorrupt: true });
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
  cur.mcpServers = cur.mcpServers || {};
  cur.mcpServers.memory_vault = buildMcpEntry(path.join(skillDir, 'scripts', 'memory-mcp-server.mjs'), clientName);
  console.log(`[${label}] Registering MCP server in ${mcpPath}`);
  writeJsonSafe(mcpPath, cur);
}

function unregisterJsonMcp(mcpPath, label) {
  if (!fs.existsSync(mcpPath)) return;
  const cur = readJsonSafe(mcpPath, { throwOnCorrupt: true });
  if (!cur?.mcpServers?.memory_vault?.args?.some(a => path.basename(a) === 'memory-mcp-server.mjs')) return;
  console.log(`[${label}] Removing MCP registration from ${mcpPath}`);
  delete cur.mcpServers.memory_vault;
  writeJsonSafe(mcpPath, cur);
}

function registerClaudeHooks(skillDir) {
  const settingsPath = getClaudeSettingsPath();
  let cur = readJsonSafe(settingsPath, { throwOnCorrupt: true });
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
  stripAnchorDexClaudeHooks(cur);
  cur.hooks = (cur.hooks && typeof cur.hooks === 'object' && !Array.isArray(cur.hooks)) ? cur.hooks : {};

  const nodeExe = quoteCmdArg(process.execPath);
  const cmdFor = (scriptName) => `${nodeExe} ${quoteCmdArg(path.join(skillDir, 'scripts', scriptName))} --claude`;
  const mappings = [
    ['SessionStart', '*', 'hook-session-start.mjs', 10],
    ['UserPromptSubmit', '*', 'hook-pre-invocation.mjs', 8],
    ['PostToolUse', 'Write|Edit|MultiEdit|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content', 'hook-post-tool.mjs', 15],
    ['Stop', '*', 'hook-stop.mjs', 15],
  ];
  for (const [ev, matcher, scriptName, timeout] of mappings) {
    if (!Array.isArray(cur.hooks[ev])) cur.hooks[ev] = [];
    cur.hooks[ev].push({
      matcher,
      hooks: [{ type: 'command', command: cmdFor(scriptName), timeout }],
    });
  }
  console.log(`[claude] Registering lifecycle hooks in ${settingsPath}`);
  writeJsonSafe(settingsPath, cur);
}

function unregisterClaudeHooks() {
  const settingsPath = getClaudeSettingsPath();
  if (!fs.existsSync(settingsPath)) return;
  const cur = readJsonSafe(settingsPath, { throwOnCorrupt: true });
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return;
  if (!stripAnchorDexClaudeHooks(cur)) return;
  console.log(`[claude] Removing AnchorDex lifecycle hooks from ${settingsPath}`);
  writeJsonSafe(settingsPath, cur);
}

function installClaude() {
  const claudeConfigBase = getClaudeBaseDir();
  const skillDir = path.join(claudeConfigBase || path.join(HOME, '.claude'), 'skills', 'memory-vault');
  installSkillBundle(skillDir);
  if (!NO_MCP) registerJsonMcp(getClaudeMcpPath(), skillDir, 'claude', 'claude');
  if (!NO_HOOKS) registerClaudeHooks(skillDir);
}

function installCursor() {
  const skillDir = path.join(HOME, '.cursor', 'skills', 'memory-vault');
  installSkillBundle(skillDir);
  if (!NO_MCP) registerJsonMcp(path.join(HOME, '.cursor', 'mcp.json'), skillDir, 'cursor', 'cursor');
}

function tomlString(val) {
  return JSON.stringify(String(val)).replace(/\x7f/g, '\\u007f');
}

function installCodex() {
  const skillDir = path.join(HOME, '.codex', 'skills', 'memory-vault');
  installSkillBundle(skillDir);
  if (!NO_MCP) {
    const cfgPath = path.join(HOME, '.codex', 'config.toml');
    const mcpScript = tomlString(path.join(skillDir, 'scripts', 'memory-mcp-server.mjs'));
    const cmdExe = tomlString(process.execPath);
    const envLines = ['MEMORY_VAULT_CLIENT = "codex"'];
    envLines.push(`MEMORY_VAULT_DIR = ${tomlString(VAULT_DIR)}`);
    const block = [
      '[mcp_servers.memory_vault]',
      `command = ${cmdExe}`,
      `args = [${mcpScript}]`,
      '',
      '[mcp_servers.memory_vault.env]',
      ...envLines,
      '',
    ].join('\n');
    if (fs.existsSync(cfgPath)) {
      const existing = fs.readFileSync(cfgPath, 'utf8');
      const spliced = spliceCodexMcpBlock(existing, block);
      console.log(`[codex] ${spliced.found ? 'Updating' : 'Appending'} [mcp_servers.memory_vault] in ${cfgPath}`);
      writeTextBackedUp(cfgPath, spliced.text);
    } else {
      console.log(`[codex] Creating ${cfgPath}`);
      if (!DRY) writeFileAtomic(cfgPath, block);
    }
  }
}

function installDsh() {
  const skillDir = path.join(HOME, '.dsh', 'skills', 'memory-vault');
  installSkillBundle(skillDir);
  console.log(`[dsh] Skill ready at ${skillDir} (DSH loads SKILL.md natively and calls scripts/memory-*.mjs).`);
}

function uninstallAntigravity() {
  removeDirSafe(path.join(HOME, '.gemini', 'config', 'plugins', 'memory-vault'), 'antigravity');
}

function uninstallClaude() {
  const claudeConfigBase = getClaudeBaseDir();
  removeDirSafe(path.join(claudeConfigBase || path.join(HOME, '.claude'), 'skills', 'memory-vault'), 'claude');
  if (!NO_MCP) unregisterJsonMcp(getClaudeMcpPath(), 'claude');
  if (!NO_HOOKS) unregisterClaudeHooks();
}

function uninstallCursor() {
  removeDirSafe(path.join(HOME, '.cursor', 'skills', 'memory-vault'), 'cursor');
  if (!NO_MCP) unregisterJsonMcp(path.join(HOME, '.cursor', 'mcp.json'), 'cursor');
}

function uninstallCodex() {
  removeDirSafe(path.join(HOME, '.codex', 'skills', 'memory-vault'), 'codex');
  if (!NO_MCP) {
    const cfgPath = path.join(HOME, '.codex', 'config.toml');
    if (fs.existsSync(cfgPath)) {
      const existing = fs.readFileSync(cfgPath, 'utf8');
      const spliced = spliceCodexMcpBlock(existing, '');
      if (spliced.found) {
        console.log(`[codex] Removing [mcp_servers.memory_vault] from ${cfgPath}`);
        writeTextBackedUp(cfgPath, spliced.text);
      }
    }
  }
}

function uninstallDsh() {
  removeDirSafe(path.join(HOME, '.dsh', 'skills', 'memory-vault'), 'dsh');
}

function installationDir(target) {
  if (target === 'skill') return resolveHome(CUSTOM_SKILL_DIR);
  if (target === 'antigravity') return path.join(HOME, '.gemini', 'config', 'plugins', 'memory-vault');
  const base = target === 'claude' && getClaudeBaseDir() || path.join(HOME, '.' + target);
  return path.join(base, 'skills', 'memory-vault');
}

function preflight(targets) {
  const dirs = targets.map(installationDir);
  const installed = new Set(dirs.map(readPluginConfigVault).filter(Boolean));
  if (!UNINSTALL && !RAW_VAULT && !process.env.MEMORY_VAULT_DIR) {
    if (installed.size > 1) throw new Error('Multiple Vault paths in use. Choose one with --vault.');
    if (installed.size === 1) VAULT_DIR = [...installed][0];
  }
  if (!UNINSTALL) {
    for (const dir of dirs) {
      if (overlaps(dir, VAULT_DIR)) throw new Error('Keep the Vault outside installation directories.');
      const pkg = readJsonSafe(path.join(dir, 'package.json'), { throwOnCorrupt: true });
      if ((pkg || fs.existsSync(path.join(dir, 'SKILL.md')) || fs.existsSync(path.join(dir, 'plugin.json'))) &&
          pkg?.name !== 'anchordex') throw new Error('Unmanaged installation directory: ' + dir);
    }
  }
  const checkJSON = (file, key) => {
    const obj = readJsonSafe(file, { throwOnCorrupt: true });
    if (obj === null) return;
    if (typeof obj !== 'object' || Array.isArray(obj) ||
        (key in obj && (!obj[key] || typeof obj[key] !== 'object' || Array.isArray(obj[key])))) {
      throw new Error('Invalid ' + key + ' in ' + file);
    }
    if (key === 'hooks' && Object.values(obj.hooks || {}).some(v => !Array.isArray(v))) {
      throw new Error('Invalid hook groups in ' + file);
    }
    const server = obj.mcpServers?.memory_vault;
    if (!UNINSTALL && server && !server.args?.some(a => path.basename(a) === 'memory-mcp-server.mjs')) {
      throw new Error('Conflicting memory_vault registration in ' + file);
    }
  };
  if (targets.includes('claude')) {
    if (!NO_HOOKS) checkJSON(getClaudeSettingsPath(), 'hooks');
    if (!NO_MCP) checkJSON(getClaudeMcpPath(), 'mcpServers');
  }
  if (!NO_MCP && targets.includes('cursor')) checkJSON(path.join(HOME, '.cursor', 'mcp.json'), 'mcpServers');
  if (!NO_MCP && targets.includes('codex')) {
    const file = path.join(HOME, '.codex', 'config.toml');
    if (fs.existsSync(file)) spliceCodexMcpBlock(fs.readFileSync(file, 'utf8'), '', { requireOwned: true });
  }
}

export { tomlString, spliceCodexMcpBlock, inspectCodexMcp, readJsonSafe };

if (isMainModule(import.meta.url)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  if (['target', 'skill-dir', 'vault'].some(key => options[key] !== undefined && !options[key].trim())) {
    throw new Error('Empty installer option');
  }
  if (STATUS) {
    printStatus();
    process.exit(0);
  }

  let targets;
  if (TARGET === 'all') {
    targets = ['antigravity', 'codex', 'claude', 'cursor', 'dsh'];
  } else if (TARGET === 'auto') {
    targets = detectClients();
    if (targets.length === 0) {
      console.log('No supported agent config directories detected (~/.gemini, ~/.codex, ~/.claude, ~/.claude.json, ~/.cursor, ~/.dsh).');
      if (!UNINSTALL) {
        console.log('Run explicitly with: node scripts/install.mjs --target <antigravity|codex|claude|cursor|dsh>');
        console.log('Or install standalone: node scripts/install.mjs --target skill --skill-dir <dir> --no-mcp');
      }
      process.exit(0);
    }
    console.log(`[auto] Detected clients: ${targets.join(', ')}`);
  } else {
    targets = [TARGET];
  }

  for (const t of targets) {
    if (!['antigravity', 'codex', 'claude', 'cursor', 'dsh', 'skill'].includes(t)) {
      console.error('Unknown target: ' + t);
      process.exit(2);
    }
    if (t === 'skill' && !CUSTOM_SKILL_DIR) {
      console.error('--skill-dir <dir> is required when --target skill');
      process.exit(2);
    }
  }

  preflight(targets);
  if (UNINSTALL) {
    for (const t of targets) {
      if (t === 'antigravity') uninstallAntigravity();
      else if (t === 'codex') uninstallCodex();
      else if (t === 'claude') uninstallClaude();
      else if (t === 'cursor') uninstallCursor();
      else if (t === 'dsh') uninstallDsh();
      else if (t === 'skill') removeDirSafe(resolveHome(CUSTOM_SKILL_DIR), 'skill');
    }
    console.log(`[vault] Preserved user vault at ${VAULT_DIR} (never deleted by --uninstall).`);
    console.log(DRY ? 'DRY_RUN_COMPLETE' : 'UNINSTALL_COMPLETE ✓');
    process.exit(0);
  }

  initVaultSkeleton();

  for (const t of targets) {
    if (t === 'antigravity') installAntigravity();
    else if (t === 'codex') installCodex();
    else if (t === 'claude') installClaude();
    else if (t === 'cursor') installCursor();
    else if (t === 'dsh') installDsh();
    else if (t === 'skill') installSkillBundle(resolveHome(CUSTOM_SKILL_DIR));
  }

  console.log(DRY ? 'DRY_RUN_COMPLETE' : 'INSTALL_COMPLETE ✓');
}
