// memory-lib.mjs — Shared card parser, credibility auditor, and path resolver
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
  }
}

export function normalizeConvId(raw) {
  const s = String(raw || '').trim();
  const cleaned = (s || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned || 'default';
}

export function parseIntParam(raw, fallback, { min = 1, max = Infinity } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export function resolveUserPath(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return HOME;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(HOME, s.slice(2));
  return path.resolve(s);
}

function normalizePathForCmp(p) {
  const resolved = path.resolve(p);
  return (process.platform === 'win32' || process.platform === 'darwin')
    ? resolved.toLowerCase()
    : resolved;
}

function isUnderRoot(target, root) {
  const cmpTarget = normalizePathForCmp(target);
  const cmpRoot = normalizePathForCmp(root);
  if (cmpTarget === cmpRoot) return false;
  const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  return cmpTarget.startsWith(prefix);
}

function realpathNearest(targetPath) {
  const parts = [];
  let cur = path.resolve(targetPath);
  while (true) {
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = path.dirname(cur);
        if (parent === cur) return parts.length ? path.join(cur, ...parts) : cur;
        parts.unshift(path.basename(cur));
        cur = parent;
        continue;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      let resolved;
      try {
        resolved = fs.realpathSync(cur);
      } catch {
        throw new Error('Dangling symlink in path: ' + cur);
      }
      return parts.length ? path.join(resolved, ...parts) : resolved;
    }
    const realBase = fs.realpathSync(cur);
    return parts.length ? path.join(realBase, ...parts) : realBase;
  }
}

export function safeResolveRel(rawRel, vaultRoot = VAULT) {
  const s = String(rawRel || '').trim();
  if (!s || s.includes('\0') || s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:/.test(s)) {
    throw new Error('Invalid relative path: ' + rawRel);
  }
  const norm = s.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.split('/').some((seg) => seg === '..' || seg === '')) {
    throw new Error('Invalid relative path: ' + rawRel);
  }
  const resolvedRoot = path.resolve(vaultRoot);
  const abs = path.resolve(resolvedRoot, norm.replace(/\//g, path.sep));
  if (!isUnderRoot(abs, resolvedRoot)) {
    throw new Error('Path escapes memory-vault root: ' + rawRel);
  }
  const realRoot = realpathNearest(resolvedRoot);
  let cur = realRoot;
  for (const seg of norm.split('/')) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error('Path escapes memory-vault root via symlink: ' + rawRel);
    }
  }
  const realAbs = realpathNearest(path.resolve(realRoot, norm.replace(/\//g, path.sep)));
  if (!isUnderRoot(realAbs, realRoot)) {
    throw new Error('Path escapes memory-vault root via symlink: ' + rawRel);
  }
  return { norm, abs: realAbs };
}

export function writeFileAtomic(targetPath, content) {
  const abs = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    if (typeof content === 'string') fs.writeFileSync(tmp, content, 'utf8');
    else fs.writeFileSync(tmp, content);
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmp, abs);
        return;
      } catch (err) {
        lastErr = err;
        if (!err || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt === 3) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
      }
    }
    throw lastErr;
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

export function readPluginVaultDir() {
  for (const dir of [LIB_DIR, path.resolve(LIB_DIR, '..')]) {
    const cfgPath = path.join(dir, 'plugin-config.json');
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
      if (cfg && typeof cfg.vaultDir === 'string' && cfg.vaultDir.trim()) {
        return resolveUserPath(cfg.vaultDir);
      }
    } catch {}
  }
  return '';
}

export function installedVaults() {
  const dirs = [
    path.join(HOME, '.gemini', 'config', 'plugins', 'memory-vault'),
    ...['claude', 'codex', 'cursor', 'dsh'].map(client => path.join(
      client === 'claude' && process.env.CLAUDE_CONFIG_DIR ? resolveUserPath(process.env.CLAUDE_CONFIG_DIR) : path.join(HOME, '.' + client),
      'skills', 'memory-vault')),
  ];
  const vaults = new Set();
  for (const dir of dirs) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'plugin-config.json'), 'utf8'));
      if (cfg?.vaultDir) vaults.add(resolveUserPath(cfg.vaultDir));
    } catch {}
  }
  return [...vaults];
}

export const VAULT = resolveUserPath(process.env.MEMORY_VAULT_DIR || readPluginVaultDir() || path.join(HOME, '.memory-vault'));
export const CACHE_DIR = resolveUserPath(process.env.MEMORY_VAULT_CACHE_DIR || path.join(HOME, '.cache', 'memory-vault'));
export const BACKUP_ROOT = resolveUserPath(process.env.MEMORY_VAULT_BACKUP_DIR || path.join(CACHE_DIR, 'backups'));
const VAULT_NORM_FOR_HASH = process.platform === 'win32' ? VAULT.toLowerCase() : VAULT;
const VAULT_HASH = crypto.createHash('sha1').update(VAULT_NORM_FOR_HASH).digest('hex').slice(0, 12);
export const CACHE_FILE = process.env.MEMORY_VAULT_CACHE_FILE
  ? resolveUserPath(process.env.MEMORY_VAULT_CACHE_FILE)
  : path.join(CACHE_DIR, `memory-search-cache-${VAULT_HASH}.json`);

export const NOISE_RE = /^user-read-the-image-file-at-this-path-a(-[0-9]+)?\.md$/;
export const DAILY_RE = /^daily-\d{4}-\d{2}-\d{2}\.md$/;
export const ENV_DIRS = ['10-Env', '02-Projects', '07-Tools'];

export function isSystemArtifact(rel) {
  const norm = String(rel || '').replace(/\\/g, '/');
  if (norm === '00-System/INDEX.md' || norm === '00-System/INDEX-full.md') return true;
  if (/^00-System\/INDEX.*\.bak/.test(norm)) return true;
  return false;
}

export function isVaultCard(rel) {
  const norm = String(rel || '').replace(/\\/g, '/');
  const base = path.basename(norm);
  if (!base.endsWith('.md')) return false;
  if (isSystemArtifact(norm)) return false;
  if (NOISE_RE.test(base) || DAILY_RE.test(base)) return false;
  return true;
}

// Anchors prone to drift or fabrication
export const RE_LINENO = /[\w.\-\/\\]+\.(md|mjs|cjs|js|ts|json|ya?ml|ps1|py|go|rs|sh|cfg|txt|log|ini)\s*:\s*\d+/i;
export const RE_LNUM = /(第\s*\d+\s*行|\bL\d{2,}\b)/;
export const RE_SESSID = /session-[0-9a-f]{6,}/i;
export const RE_NUM = /\d+(\.\d+)?\s*[万亿]?\s*(张|条|个|次|行|字符|字节|字|cards?|items?|lines?|bytes?|tokens?|KB|MB|GB|%|倍|分钟|秒|毫秒)|\b\d{4,}\b/i;
export const RE_TMP = /(?:[A-Za-z]:[\\\/]|\/tmp\/)[^\s|)\]"]*[\\\/]?Temp[\\\/]?[\w.\-]+\.(ps1|py|json|png|jpg|csv|bak|js|mjs|txt|log|md)/i;
export const RE_CORRECTION = /(实测更正|就地更正|已不在盘|0 命中|不存在|已失效|已删除|False|CORRECTION|corrected)/;

// Verifiable proof commands / markers
export const RE_PROOF_CMD = /(node -e|node --|Test-Path|Get-Item|Get-ChildItem|Get-Content|Select-String|Measure-Object|Get-FileHash|readFileSync|readdirSync|Get-Command|\bstat\b|\bls\b|\bcat\b|\bgrep\b|\brg\b|\bpytest\b|\bcurl\b)/i;
export const RE_PROOF_TXT = /(实测|已实测|本机实测|复跑|已复跑|可复现|可复跑|取证命令|自证|已核验|当场实测|verified|measured|reproduced|benchmarked|tested locally)/i;
// Honest uncertainty / deduction markers
export const RE_HONEST = /(未验证|未复核|未核实|没有本机证据|无法核对|待复核|存疑|未确认|未知|unverified|untested|not verified|deduced|hypothesis)/i;

export function walk(dir, acc = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    if (e.isSymbolicLink()) continue;
    if (e.name === '.git' || e.name === '.cache' || e.name === 'node_modules' || e.name === '.state') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (e.isFile() && e.name.endsWith('.md')) acc.push(p);
  }
  return acc;
}

function unquoteScalar(v) {
  const s = String(v).trim();
  if (s.length >= 2) {
    if (s[0] === '"' && s[s.length - 1] === '"') {
      return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (s[0] === "'" && s[s.length - 1] === "'") {
      return s.slice(1, -1).replace(/''/g, "'");
    }
  }
  return s;
}

function splitInlineList(inner) {
  const items = [];
  let cur = '';
  let quote = '';
  const hasComma = (() => {
    let q = '';
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (q) {
        if (ch === '\\' && q === '"') { i++; continue; }
        if (ch === q) q = '';
      } else if (ch === '"' || ch === "'") {
        q = ch;
      } else if (ch === ',') {
        return true;
      }
    }
    return false;
  })();
  const sep = hasComma ? ',' : (inner.includes('·') ? '·' : ',');
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        cur += inner[++i];
      } else if (ch === quote) {
        quote = '';
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === sep) {
      const val = unquoteScalar(cur);
      if (val) items.push(val);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const tail = unquoteScalar(cur);
  if (tail) items.push(tail);
  return items;
}

function stripScalarValue(v) {
  const s = String(v).trim();
  if (!s) return '';
  if (s[0] === '"' || s[0] === "'") {
    const q = s[0];
    let i = 1;
    while (i < s.length) {
      if (q === '"' && s[i] === '\\' && i + 1 < s.length) { i += 2; continue; }
      if (s[i] === q) {
        if (q === "'" && i + 1 < s.length && s[i + 1] === "'") { i += 2; continue; }
        const tail = s.slice(i + 1).trim();
        if (!tail || tail.startsWith('#')) return unquoteScalar(s.slice(0, i + 1));
        break;
      }
      i++;
    }
    return unquoteScalar(s);
  }
  return s.replace(/\s+#.*$/, '').trim();
}

const FORBIDDEN_FM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function parseCard(text) {
  const m = String(text || '').match(/^\uFEFF?---\r?\n([\s\S]*?\r?\n)?---[ \t]*(?=\r?\n|$)/);
  if (!m) return { fm: null, body: String(text || ''), raw: '' };
  const o = Object.create(null);
  let listKey = null;
  for (const line of String(m[1] || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const itemMatch = line.match(/^\s*-\s+(.*)$/);
    if (itemMatch && listKey) {
      if (!Array.isArray(o[listKey])) o[listKey] = [];
      const itemVal = stripScalarValue(itemMatch[1]);
      if (itemVal) o[listKey].push(itemVal);
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      listKey = null;
      continue;
    }
    const k = kvMatch[1].trim();
    if (FORBIDDEN_FM_KEYS.has(k)) {
      listKey = null;
      continue;
    }
    const rawVal = kvMatch[2].trim();
    if (!rawVal || rawVal.startsWith('#')) {
      o[k] = '';
      listKey = k;
    } else if (rawVal.startsWith('[') && (rawVal.endsWith(']') || /\]\s+#/.test(rawVal))) {
      const closeIdx = rawVal.lastIndexOf(']');
      const inner = rawVal.slice(1, closeIdx).trim();
      o[k] = inner ? splitInlineList(inner) : [];
      listKey = null;
    } else {
      o[k] = stripScalarValue(rawVal);
      listKey = null;
    }
  }
  return { fm: o, body: String(text).slice(m[0].length), raw: m[0] };
}

export function latestCorrection(body) {
  return String(body).match(/^> \*\*[^*]+ CORRECTION\*\*: Claim ".*?" -> Verified "(.*)"\.$/m)?.[1] || '';
}

export function firstLine(body) {
  const corrected = latestCorrection(body);
  if (corrected) return corrected.slice(0, 150);
  let inFence = false;
  for (const line of String(body || '').split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('```') || t.startsWith('~~~')) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (!t || t.startsWith('#') || t.startsWith('>') || t === '---') continue;
    return t.replace(/\s+/g, ' ').slice(0, 150);
  }
  return '';
}

export function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

export function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return localDay(d) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

export function daysSince(iso, nowMs) {
  const t = Date.parse(String(iso).slice(0, 10) + 'T00:00:00');
  if (Number.isNaN(t)) return -1;
  return Math.floor(((nowMs || Date.now()) - t) / 86400000);
}

export function checkReplacement(rel, target, root = VAULT) {
  const seen = new Set([safeResolveRel(rel, root).abs]);
  while (target) {
    try {
      const { norm, abs } = safeResolveRel(target, root);
      if (!isVaultCard(norm)) return 'Replacement must be a card';
      if (seen.has(abs)) return 'Circular supersession: ' + norm;
      seen.add(abs);
      const { fm } = parseCard(fs.readFileSync(abs, 'utf8'));
      if (!fm || fm.status === 'reverted') return 'Invalid replacement: ' + norm;
      if (fm.status !== 'superseded') return '';
      target = fm.superseded_by;
    } catch {
      return 'Invalid or missing replacement: ' + target;
    }
  }
  return 'Missing superseded_by target';
}

export function auditCard(rel, text, mtimeMs, opts = {}) {
  const staleDays = opts.staleDays || 60;
  const envDays = opts.envDays || 30;
  const now = opts.nowMs || Date.now();
  const vaultRoot = opts.vault || VAULT;
  const base = path.basename(rel);
  const dir = rel.indexOf('/') >= 0 ? rel.split('/')[0] : '(root)';
  const isDaily = DAILY_RE.test(base);
  const p = opts.parsed || parseCard(text);
  const fm = p.fm;
  const body = p.body;
  const flags = [];

  const status = (fm && fm.status) ? String(fm.status) : '(missing)';
  const isRetired = (status === 'superseded' || status === 'reverted');
  const isArchived = (status === 'archived');
  const appliesWhen = (fm && fm.applies_when) ? String(fm.applies_when).trim() : '';
  const notWhen = (fm && fm.not_when) ? String(fm.not_when).trim() : '';
  const verifiedAt = (fm && fm.verified_at) ? String(fm.verified_at).slice(0, 10) : '';
  const evidence = (fm && fm.evidence) ? String(fm.evidence).trim() : '';
  const supersededBy = (fm && fm.superseded_by) ? String(fm.superseded_by).trim() : '';
  const supersededAt = (fm && fm.superseded_at) ? String(fm.superseded_at).slice(0, 10) : '';

  const hasProofTxt = RE_PROOF_TXT.test(body);
  const honest = RE_HONEST.test(body);
  const nLine = RE_LINENO.test(body) || RE_LNUM.test(body);
  const nSess = RE_SESSID.test(body);
  const nNum = RE_NUM.test(body);
  const hasCorrMark = RE_CORRECTION.test(body);
  const tmpPath = RE_TMP.test(body) && !hasCorrMark && !honest;
  const hasAnchor = nLine || nSess || nNum;
  const proven = !honest && hasProofTxt;

  if (!fm) flags.push({ code: 'NOFM', sev: 'red', why: 'Missing YAML frontmatter (invisible to index/search)' });
  if (status === 'superseded') {
    const why = checkReplacement(rel, supersededBy, vaultRoot);
    if (why) flags.push({ code: 'BROKEN_SUPERSEDE', sev: 'red', why });
  }
  if (fm && !['approved', 'archived', 'draft', 'pending', 'superseded', 'reverted'].includes(status)) {
    flags.push({ code: 'BAD_STATUS', sev: 'warn', why: 'Unknown or missing status' });
  }
  if (verifiedAt && (status === 'draft' || Number.isNaN(Date.parse(verifiedAt)))) {
    flags.push({ code: 'BAD_VERIFICATION', sev: 'warn', why: 'Unexpected or invalid verified_at' });
  }
  if (!isRetired) {
    if (tmpPath && !isDaily) flags.push({ code: 'TMPPATH', sev: 'warn', why: 'References ephemeral temp file without correction/unverified marker' });
    if (!isDaily) {
      if (nNum && !proven && !honest) flags.push({ code: 'NUMUNPROVEN', sev: 'warn', why: 'Contains specific numbers without verification marker or unverified note' });
      if (nLine && !proven && !honest) flags.push({ code: 'LINENOUNPROVEN', sev: 'warn', why: 'Contains file:line anchor without verification marker or unverified note' });
      if (nSess && !proven && !honest) flags.push({ code: 'SESSIDUNPROVEN', sev: 'warn', why: 'References session id without verification marker' });
    }
  }
  if (honest) flags.push({ code: 'HONEST', sev: 'warn', why: 'Explicitly marked unverified/deduced (honest downgrade)' });
  if (!isDaily && !isRetired && !appliesWhen) {
    flags.push({ code: 'NO_APPLIES_WHEN', sev: 'info', why: 'Missing applies_when field' });
  }

  const updated = (fm && fm.updated) ? String(fm.updated).slice(0, 10) : localDay(new Date(mtimeMs));
  const age = daysSince(updated, now);
  const verifyAge = verifiedAt ? daysSince(verifiedAt, now) : -1;
  const effectiveEnvAge = verifyAge >= 0 ? verifyAge : age;

  if (!isRetired && !isArchived && (status === 'draft' || status === 'pending') && age >= staleDays) {
    flags.push({ code: 'STALE', sev: 'info', why: `Remained in ${status} for ${age} days` });
  }
  if (!isRetired && !isArchived && ENV_DIRS.indexOf(dir) >= 0 && effectiveEnvAge >= envDays) {
    flags.push({ code: 'ENVSTALE', sev: 'warn', why: `Env/project card unverified for ${effectiveEnvAge} days` });
  }

  const red = flags.filter((f) => f.sev === 'red').length;
  const warn = flags.filter((f) => f.sev === 'warn').length;
  const tier = red ? 1 : (warn ? 2 : 3);

  return {
    rel, base, dir,
    title: (fm && fm.title) ? String(Array.isArray(fm.title) ? fm.title[0] : fm.title) : base.replace(/\.md$/, ''),
    tags: (fm && Array.isArray(fm.tags)) ? fm.tags : ((fm && fm.tags) ? [String(fm.tags)] : []),
    status, updated, age,
    appliesWhen, notWhen, verifiedAt, evidence, supersededBy, supersededAt, isRetired, isArchived,
    desc: firstLine(body), flags, tier,
    hasProof: proven, hasAnchor, honest,
    redCount: red, warnCount: warn,
  };
}

// Scope is an explicit label, never guessed from a shared server's working directory.
export function projectId(value = process.env.MEMORY_VAULT_PROJECT) {
  if (value == null) return '';
  if (typeof value !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}._/@-]{0,127}$/u.test(value)) {
    throw new Error('Expected a project ID such as owner/repo');
  }
  return value;
}

export function searchCard(rel, st, parsed, au) {
  return {
    rel, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size,
    project: parsed.fm?.project_id == null ? '' : String(parsed.fm.project_id).trim() || '(invalid)',
    kind: String(parsed.fm?.kind || '').trim().toLowerCase(),
    title: au.title, status: au.status, tier: au.tier, tags: au.tags,
    isRetired: au.isRetired, isArchived: au.isArchived, updated: au.updated,
    appliesWhen: au.appliesWhen, notWhen: au.notWhen, verifiedAt: au.verifiedAt,
    supersededBy: au.supersededBy, snippetBase: au.desc,
    body: parsed.body.replace(/\r\n/g, '\n'),
  };
}

export function scanVault(opts = {}) {
  const vaultRoot = opts.vault || VAULT;
  const now = opts.nowMs || Date.now();
  const files = walk(vaultRoot, []);
  const cards = [];
  let daily = 0, noise = 0;
  for (const f of files) {
    const base = path.basename(f);
    const rel = path.relative(vaultRoot, f).replace(/\\/g, '/');
    if (isSystemArtifact(rel)) continue;
    if (NOISE_RE.test(base)) { noise++; continue; }
    if (DAILY_RE.test(base)) { daily++; continue; }
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const st = fs.statSync(f);
    cards.push(auditCard(rel, text, st.mtimeMs, { staleDays: opts.staleDays, envDays: opts.envDays, nowMs: now, vault: vaultRoot }));
  }
  return { cards, daily, noise, scanned: files.length };
}
