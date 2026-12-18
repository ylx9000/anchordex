#!/usr/bin/env node
// memory-mcp-server.mjs — Zero-dependency stdio JSON-RPC 2.0 MCP Server for Memory Vault
import fs from 'node:fs';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  VAULT,
  BACKUP_ROOT,
  parseCard,
  auditCard,
  scanVault,
  isVaultCard,
  writeFileAtomic,
  safeResolveRel,
  localDay,
  parseIntParam,
} from './memory-lib.mjs';
import { verifyCandidate } from './memory-verify.mjs';
import { withVaultLock } from './vault-lock.mjs';
import { searchMemory } from './memory-search.mjs';

const execFile = promisify(execFileCb);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
let PKG_VERSION = '1.1.0';
try {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(HERE, '..', 'package.json'), 'utf8'));
  if (pkg?.version) PKG_VERSION = String(pkg.version);
} catch {}
const VALID_KINDS = new Set(['env', 'mistake', 'tool', 'project', 'knowledge', 'relation', 'note', 'system', 'prompt']);
const ALLOWED_TOP_DIRS = new Set(['00-System', '02-Projects', '03-Knowledge', '05-Prompts', '07-Tools', '08-Mistakes', '10-Env', '20-Relation']);

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const sendResult = (id, result) => send({ jsonrpc: '2.0', id, result });
const sendError = (id, code, message, data) => {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  send({ jsonrpc: '2.0', id, error: err });
};

const stripBom = (s) => String(s).replace(/^\uFEFF/, '');

async function runTool(scriptName, args = []) {
  const scriptPath = path.join(HERE, scriptName);
  try {
    const { stdout, stderr } = await execFile(process.execPath, [scriptPath, ...args], {
      encoding: 'utf8',
      maxBuffer: 12 * 1024 * 1024,
      windowsHide: true,
      timeout: 30000,
    });
    return { exitCode: 0, stdout: stdout || '', stderr: stderr || '' };
  } catch (e) {
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ? String(e.stdout) : '',
      stderr: e.stderr ? String(e.stderr) : (e.message || String(e)),
    };
  }
}

function tryJson(text) {
  try { return JSON.parse(String(text || '').trim()); } catch { return null; }
}

function yamlScalar(v) {
  const s = String(v ?? '').replace(/\r?\n/g, ' ').trim();
  if (!s) return '""';
  if (/[:#\[\]{},&*!|>'"%@`]|^\s|\s$/.test(s)) {
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  }
  return s;
}

function summarizeAudit() {
  const { cards, daily, scanned } = scanVault({ vault: VAULT });
  const tiers = { star1: 0, star2: 0, star3: 0 };
  const codes = {};
  let active = 0, retired = 0, archived = 0, appliesWhenActive = 0, verifiedAtActive = 0;
  for (const c of cards) {
    if (c.isRetired) retired++;
    else {
      active++;
      if (c.isArchived) archived++;
      if (c.appliesWhen) appliesWhenActive++;
      if (c.verifiedAt) verifiedAtActive++;
    }
    tiers['star' + c.tier] = (tiers['star' + c.tier] || 0) + 1;
    for (const f of c.flags) codes[f.code] = (codes[f.code] || 0) + 1;
  }
  return { scanned: cards.length, active, archived, retired, daily, filesScanned: scanned, applies_when: appliesWhenActive, verified_at: verifiedAtActive, tiers, codes };
}

let activeReaders = 0;
let writerActive = false;
const readWaiters = [];
const writeWaiters = [];

function drainLocks() {
  if (writerActive) return;
  if (writeWaiters.length > 0) {
    if (activeReaders === 0) {
      writerActive = true;
      const nextWrite = writeWaiters.shift();
      nextWrite();
    }
    return;
  }
  while (readWaiters.length > 0) {
    activeReaders++;
    const nextRead = readWaiters.shift();
    nextRead();
  }
}

async function withReadLock(fn) {
  if (writerActive || writeWaiters.length > 0) {
    await new Promise((resolve) => readWaiters.push(resolve));
  } else {
    activeReaders++;
  }
  try {
    return await fn();
  } finally {
    activeReaders--;
    drainLocks();
  }
}

async function withWriteLock(fn) {
  if (writerActive || activeReaders > 0 || writeWaiters.length > 0) {
    await new Promise((resolve) => writeWaiters.push(resolve));
  } else {
    writerActive = true;
  }
  try {
    return await fn();
  } finally {
    writerActive = false;
    drainLocks();
  }
}

async function handleIndex(args) {
  const action = args?.action === 'rebuild' ? 'rebuild' : 'read';
  const maxChars = Math.max(1000, Math.min(parseIntParam(args?.max_chars, 16000, { min: 1 }), 50000));
  const indexPath = path.join(VAULT, '00-System', 'INDEX.md');
  let rebuildOut = null;
  if (action === 'rebuild') {
    const res = await runTool('memory-index.mjs', ['--write']);
    rebuildOut = { exitCode: res.exitCode, output: (res.stdout + '\n' + res.stderr).trim() };
    if (res.exitCode !== 0) throw new Error('memory-index --write failed: ' + rebuildOut.output);
  } else if (!fs.existsSync(indexPath)) {
    const res = await runTool('memory-index.mjs', ['--init', '--write']);
    rebuildOut = { autoInitialized: true, exitCode: res.exitCode, output: (res.stdout + '\n' + res.stderr).trim() };
    if (res.exitCode !== 0) throw new Error('memory-index --init --write failed: ' + rebuildOut.output);
  }
  const content = fs.existsSync(indexPath) ? stripBom(fs.readFileSync(indexPath, 'utf8')) : '';
  const truncated = content.length > maxChars;
  const result = {
    vault: VAULT,
    action,
    length: content.length,
    truncated,
    content: truncated ? content.slice(0, maxChars) + '\n...(truncated)' : content,
  };
  if (rebuildOut) result.rebuild = rebuildOut;
  if (args?.include_audit) result.audit = summarizeAudit();
  return result;
}

async function handleSearch(args) {
  return searchMemory({
    query: args?.query,
    kind: args?.kind,
    tag: args?.tag,
    includeRetired: Boolean(args?.include_retired),
    limit: args?.limit,
  });
}

async function handleRead(args) {
  const { norm, abs } = safeResolveRel(args?.rel);
  if (!fs.existsSync(abs)) throw new Error('Card not found: ' + norm);
  const raw = fs.readFileSync(abs, 'utf8');
  const hasBom = raw.charCodeAt(0) === 0xFEFF;
  const content = stripBom(raw);
  const st = fs.statSync(abs);
  const meta = isVaultCard(norm) ? auditCard(norm, content, st.mtimeMs, { vault: VAULT }) : null;
  return {
    rel: norm,
    abs,
    hasBom,
    bytes: Buffer.byteLength(content, 'utf8'),
    meta: meta ? {
      title: meta.title,
      status: meta.status,
      tier: meta.tier,
      tags: meta.tags,
      applies_when: meta.appliesWhen || undefined,
      not_when: meta.notWhen || undefined,
      verified_at: meta.verifiedAt || undefined,
      evidence: meta.evidence || undefined,
      superseded_by: meta.supersededBy || undefined,
      superseded_at: meta.supersededAt || undefined,
      flags: meta.flags,
    } : undefined,
    notice: meta?.status === 'superseded'
      ? `This card is superseded. Read replacement instead: ${meta.supersededBy || '(unspecified)'}`
      : (meta?.status === 'reverted'
        ? 'This card is reverted.'
        : (meta && meta.tier < 3
          ? `Credibility ★${meta.tier} (${(meta.flags || []).filter((f) => f.sev !== 'info').map((f) => f.code).join('+') || 'needs review'}). Re-verify anchors before citing.`
          : undefined)),
    content,
  };
}

function commitWrite(args) {
  const { norm, abs } = safeResolveRel(args?.rel);
  const topDir = norm.split('/')[0];
  if (!norm.endsWith('.md') || !ALLOWED_TOP_DIRS.has(topDir)) {
    throw new Error('Card path must be inside a category directory and end with .md: ' + norm);
  }
  if (!isVaultCard(norm)) {
    throw new Error('Cannot overwrite index/daily/noise artifact via memory_write: ' + norm);
  }
  const kind = String(args?.kind || '').trim().toLowerCase();
  if (!VALID_KINDS.has(kind)) throw new Error('Invalid kind; allowed: ' + [...VALID_KINDS].join(', '));
  const title = String(args?.title || '').trim();
  const appliesWhen = String(args?.applies_when || '').trim();
  const tags = Array.isArray(args?.tags) ? args.tags.map((t) => String(t).trim()).filter(Boolean) : [];
  const body = stripBom(String(args?.body || '')).replace(/\r\n/g, '\n').trim();
  if (!title || !appliesWhen || tags.length === 0 || !body) {
    throw new Error('title, tags[], applies_when, and body must all be non-empty');
  }
  if (appliesWhen.length < 4 || /^(?:todo|none|null|n\/a|待补充|无)$/i.test(appliesWhen)) {
    throw new Error('applies_when must specify a concrete applicability condition');
  }
  if (/^---\r?\n/.test(body)) {
    throw new Error('body must not include YAML frontmatter (generated automatically)');
  }

  const existed = fs.existsSync(abs);
  if (existed && args?.overwrite !== true) {
    throw new Error(`Card already exists (${norm}). Use memory_correct or pass overwrite: true.`);
  }

  let created = localDay();
  let backupPath;
  if (existed) {
    const oldText = fs.readFileSync(abs, 'utf8');
    const oldFm = parseCard(oldText).fm;
    const rawCreated = oldFm?.created ? String(oldFm.created).trim().slice(0, 10) : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawCreated)) created = rawCreated;
  }

  const today = localDay();
  const status = ['approved', 'draft', 'pending', 'archived'].includes(args?.status) ? args.status : 'approved';
  const rawVerifiedAt = String(args?.verified_at ?? '').trim();
  let verifiedAt = '';
  let verifiedAtIgnoredDraft = false;
  if (rawVerifiedAt) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawVerifiedAt)) {
      throw new Error('verified_at must be a valid YYYY-MM-DD date');
    }
    const [vy, vm, vd] = rawVerifiedAt.split('-').map(Number);
    const dt = new Date(Date.UTC(vy, vm - 1, vd));
    if (dt.getUTCFullYear() !== vy || dt.getUTCMonth() !== vm - 1 || dt.getUTCDate() !== vd) {
      throw new Error('verified_at is not a valid calendar date: ' + rawVerifiedAt);
    }
    if (status !== 'draft') verifiedAt = rawVerifiedAt;
    else verifiedAtIgnoredDraft = true;
  }

  const fmLines = [
    '---',
    `kind: ${kind}`,
    `title: ${yamlScalar(title)}`,
    `tags: [${tags.map((t) => yamlScalar(t)).join(', ')}]`,
    `status: ${status}`,
    `created: ${created}`,
    `updated: ${today}`,
    `applies_when: ${yamlScalar(appliesWhen)}`,
  ];
  if (args?.not_when) fmLines.push(`not_when: ${yamlScalar(args.not_when)}`);
  if (verifiedAt) fmLines.push(`verified_at: ${verifiedAt}`);
  if (args?.evidence) fmLines.push(`evidence: ${yamlScalar(args.evidence)}`);
  fmLines.push('---');

  const fullText = fmLines.join('\n') + '\n\n' + body + '\n';
  const verifyReport = args.auto_verify === false ? null : verifyCandidate(norm, fullText);
  const verifyFailCount = verifyReport?.fail.length || 0;
  const verifyPassed = verifyReport ? verifyFailCount === 0 : null;
  if (verifyPassed !== false) {
    if (existed) {
      fs.mkdirSync(BACKUP_ROOT, { recursive: true });
      const bDir = fs.mkdtempSync(path.join(BACKUP_ROOT, 'mcp-write-' + created + '-'));
      backupPath = path.join(bDir, path.basename(abs));
      fs.copyFileSync(abs, backupPath);
    }
    writeFileAtomic(abs, fullText);
  }
  return { norm, abs, existed, backupPath, verifyReport, verifyPassed, verifyFailCount, verifiedAtIgnoredDraft };
}

async function handleWrite(args) {
  const { norm, abs, existed, backupPath, verifyReport, verifyPassed, verifyFailCount, verifiedAtIgnoredDraft } =
    withVaultLock(() => commitWrite(args));
  let indexOut = null;
  if (args?.auto_index !== false) {
    if (verifyPassed === false) {
      indexOut = { skipped: true, reason: 'memory-verify failed; skipped INDEX.md and cache rebuild' };
    } else {
      const iRes = await runTool('memory-index.mjs', ['--write']);
      indexOut = { exitCode: iRes.exitCode, output: (iRes.stdout + ' ' + iRes.stderr).trim() };
    }
  }

  const out = {
    ok: verifyPassed !== false && !indexOut?.exitCode,
    rel: norm,
    abs,
    committed: verifyPassed !== false,
    overwrote: existed && verifyPassed !== false,
    backupPath,
    verifyPassed,
    verify: verifyReport,
    index: indexOut,
  };
  if (indexOut?.exitCode) out.error = 'Card committed but indexing failed. Retry memory_index rebuild.';
  if (verifiedAtIgnoredDraft) out.note = 'status=draft omits verified_at automatically.';
  if (verifyPassed === false) {
    out.error = `${verifyFailCount} memory-verify FAIL(s); index rebuild skipped. No changes committed. Correct the input and retry.`;
    out.warning = out.error;
  }
  return out;
}

async function handleCorrect(args) {
  const { norm, abs } = safeResolveRel(args?.rel);
  if (!fs.existsSync(abs)) throw new Error('Card not found: ' + norm);
  const cliArgs = ['--json', '--', norm];
  if (args?.supersede_target) cliArgs.push('--supersede', safeResolveRel(args.supersede_target).norm);
  if (args?.claim) cliArgs.push('--claim', String(args.claim));
  if (args?.actual) cliArgs.push('--actual', String(args.actual));
  if (args?.cmd) cliArgs.push('--cmd', String(args.cmd));
  if (args?.verify) cliArgs.push('--verify');
  if (args?.dry) cliArgs.push('--dry');

  const res = await runTool('memory-correct.mjs', cliArgs);
  const result = tryJson(res.stdout);
  if (!result?.verify) throw new Error('memory-correct failed: ' + (res.stderr || res.stdout).trim());
  if (res.exitCode !== 0) {
    return { ...result, ok: false, rel: norm, verifyPassed: false, index: { skipped: true },
      error: 'Correction failed verification. No changes committed.' };
  }
  const out = { ...result, ok: true, rel: norm, verifyPassed: true, index: null };
  if (result.committed && args?.rebuild !== false) {
    const rebuild = await runTool('memory-index.mjs', ['--write']);
    out.index = { exitCode: rebuild.exitCode, output: (rebuild.stdout + ' ' + rebuild.stderr).trim() };
    if (rebuild.exitCode) {
      out.ok = false;
      out.error = 'Correction committed but indexing failed. Retry memory_index rebuild.';
    }
  }
  return out;
}

async function handleVerify(args) {
  const cliArgs = ['--json'];
  if (args?.all || !args?.rel) cliArgs.unshift('--all');
  else cliArgs.unshift(safeResolveRel(args.rel).norm);
  if (args?.strict) cliArgs.push('--strict');

  const vRes = await runTool('memory-verify.mjs', cliArgs);
  const out = {
    exitCode: vRes.exitCode,
    verify: tryJson(vRes.stdout) || { raw: (vRes.stdout + '\n' + vRes.stderr).trim() },
  };
  if (out.verify.raw !== undefined) throw new Error('Invalid verifier output: ' + out.verify.raw.slice(0, 256));
  out.ok = vRes.exitCode === 0;
  if (args?.audit) out.audit = summarizeAudit();
  return out;
}

async function handleHarvest(args) {
  const days = Math.max(1, Math.min(parseIntParam(args?.days, 1, { min: 1 }), 30));
  const limit = Math.max(1, Math.min(parseIntParam(args?.limit, 15, { min: 1 }), 50));
  const client = ['all', 'claude', 'codex', 'antigravity', 'dsh'].includes(args?.client) ? args.client : 'all';
  const res = await runTool('memory-harvest.mjs', ['--days', String(days), '--client', client, '--limit', String(limit), '--json']);
  if (res.exitCode !== 0) throw new Error('memory-harvest failed: ' + (res.stderr || res.stdout).trim());
  const result = tryJson(res.stdout);
  if (!result) throw new Error('Invalid harvest JSON output');
  return result;
}

const TOOL_HANDLERS = Object.assign(Object.create(null), {
  memory_index: handleIndex,
  memory_search: handleSearch,
  memory_read: handleRead,
  memory_write: handleWrite,
  memory_correct: handleCorrect,
  memory_verify: handleVerify,
  memory_harvest: handleHarvest,
});

const TOOLS = [
  {
    name: 'memory_index',
    description: 'Read 00-System/INDEX.md or rebuild INDEX.md, INDEX-full.md, and search cache.',
    annotations: { title: 'Read or Rebuild Vault Index', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'rebuild'] },
        include_audit: { type: 'boolean' },
        max_chars: { type: 'integer' },
      },
    },
  },
  {
    name: 'memory_search',
    description: 'Search active memory cards with strict/weak synonyms, IDF weighting, and applies_when scoping.',
    annotations: { title: 'Search Memory Vault', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        kind: { type: 'string' },
        tag: { type: 'string' },
        include_retired: { type: 'boolean' },
        limit: { type: 'integer' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_read',
    description: 'Read full Markdown content and parsed credibility metadata of a vault card.',
    annotations: { title: 'Read Memory Card', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { rel: { type: 'string' } },
      required: ['rel'],
    },
  },
  {
    name: 'memory_write',
    description: 'Create or overwrite a memory card (UTF-8 no BOM, enforces applies_when, verifies anchors, rebuilds index on pass).',
    annotations: { title: 'Write Memory Card', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        rel: { type: 'string' },
        kind: { type: 'string', enum: ['env', 'mistake', 'tool', 'project', 'knowledge', 'relation', 'note', 'system', 'prompt'] },
        title: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        applies_when: { type: 'string', description: 'Required condition specifying when this card applies.' },
        body: { type: 'string', description: 'Markdown body without YAML frontmatter.' },
        status: { type: 'string', enum: ['approved', 'draft', 'pending', 'archived'] },
        not_when: { type: 'string' },
        verified_at: { type: 'string', description: 'Optional YYYY-MM-DD date. Only pass after actual verification; omitted for draft/unverified cards.' },
        evidence: { type: 'string' },
        overwrite: { type: 'boolean' },
        auto_verify: { type: 'boolean' },
        auto_index: { type: 'boolean' },
      },
      required: ['rel', 'kind', 'title', 'tags', 'applies_when', 'body'],
    },
  },
  {
    name: 'memory_correct',
    description: 'Prepend an immutable dated correction block or mark a card superseded (never deletes original text).',
    annotations: { title: 'Correct Memory Card (Immutable)', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        rel: { type: 'string' },
        claim: { type: 'string' },
        actual: { type: 'string' },
        cmd: { type: 'string' },
        verify: { type: 'boolean' },
        supersede_target: { type: 'string' },
        rebuild: { type: 'boolean' },
        dry: { type: 'boolean' },
      },
      required: ['rel'],
    },
  },
  {
    name: 'memory_verify',
    description: 'Verify file paths, line numbers, card counts, and superseded_by links across one or all cards.',
    annotations: { title: 'Verify Memory Anchors', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        rel: { type: 'string' },
        all: { type: 'boolean' },
        strict: { type: 'boolean' },
        audit: { type: 'boolean' },
      },
    },
  },
  {
    name: 'memory_harvest',
    description: 'Scan recent Claude Code, Codex, Antigravity, and DSH sessions for missed card candidates.',
    annotations: { title: 'Harvest Session Candidates', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer' },
        client: { type: 'string', enum: ['all', 'claude', 'codex', 'antigravity', 'dsh'] },
        limit: { type: 'integer' },
      },
    },
  },
];

async function dispatch(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return sendError(null, -32600, 'Invalid Request');
  }
  const { id, method, params } = req;
  if (id === undefined || id === null) return;
  if (typeof method !== 'string' || !method) {
    return sendError(id, -32600, 'Invalid Request: missing method');
  }
  try {
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return sendResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: { name: 'memory-vault', version: PKG_VERSION },
      });
    }
    if (method === 'ping') return sendResult(id, {});
    if (method === 'tools/list') return sendResult(id, { tools: TOOLS });
    if (method === 'resources/list') {
      return sendResult(id, {
        resources: [{ uri: 'memory://index', name: 'Memory Vault INDEX.md', description: 'Vault summary & routes', mimeType: 'text/markdown' }],
      });
    }
    if (method === 'resources/templates/list') {
      return sendResult(id, {
        resourceTemplates: [{ uriTemplate: 'memory://card/{rel}', name: 'Memory Card', description: 'Read a card inside the vault', mimeType: 'text/markdown' }],
      });
    }
    if (method === 'resources/read') {
      const uri = String(params?.uri || '');
      let rel = '';
      if (uri === 'memory://index') rel = '00-System/INDEX.md';
      else if (uri.startsWith('memory://card/')) {
        try {
          rel = decodeURIComponent(uri.slice('memory://card/'.length));
        } catch {
          return sendError(id, -32602, 'Invalid resource URI encoding: ' + uri);
        }
      } else return sendError(id, -32602, 'Unknown resource URI: ' + uri);
      let abs;
      try {
        ({ abs } = safeResolveRel(rel));
      } catch (e) {
        return sendError(id, -32602, e?.message || 'Invalid resource path');
      }
      if (!fs.existsSync(abs)) return sendError(id, -32002, 'Resource not found: ' + uri);
      return sendResult(id, { contents: [{ uri, mimeType: 'text/markdown', text: stripBom(fs.readFileSync(abs, 'utf8')) }] });
    }
    if (method === 'tools/call') {
      const name = String(params?.name || '');
      const args = params?.arguments ?? {};
      if (!Object.hasOwn(TOOL_HANDLERS, name)) return sendError(id, -32601, 'Unknown tool: ' + name);
      const fn = TOOL_HANDLERS[name];
      try {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected an arguments object');
        const schema = TOOLS.find(tool => tool.name === name).inputSchema;
        for (const key of schema.required || []) {
          if (!Object.hasOwn(args, key)) throw new Error('Missing argument: ' + key);
        }
        for (const [key, value] of Object.entries(args)) {
          const spec = schema.properties[key];
          if (!Object.hasOwn(schema.properties, key)) throw new Error('Unknown argument: ' + key);
          // Numeric options retain the documented fallback for invalid values.
          if (spec.type === 'integer') continue;
          if (spec.type === 'array' ? !Array.isArray(value) || value.some(v => typeof v !== 'string')
            : typeof value !== spec.type || (spec.enum && !spec.enum.includes(value))) {
            throw new Error('Invalid argument: ' + key);
          }
        }
        const res = await fn(args);
        return sendResult(id, {
          ...(res && res.ok === false ? { isError: true } : {}),
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        });
      } catch (toolErr) {
        return sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: toolErr?.message || String(toolErr) }],
        });
      }
    }
    return sendError(id, -32601, 'Unsupported method: ' + method);
  } catch (err) {
    return sendError(id, -32603, err?.message || String(err));
  }
}

const MAX_STDIN_BYTES = 16 * 1024 * 1024;
let buf = '';
let discardingOversized = false;
const WRITE_TOOLS = new Set(['memory_write', 'memory_correct', 'memory_verify', 'memory_harvest']);
const READ_TOOLS = new Set(['memory_search', 'memory_read']);

function scheduleDispatch(msg) {
  const method = msg?.method;
  if (method === 'resources/read') return withReadLock(() => dispatch(msg));
  if (method === 'tools/call') {
    const name = String(msg?.params?.name || '');
    if (WRITE_TOOLS.has(name)) return withWriteLock(() => dispatch(msg));
    if (name === 'memory_index') {
      const action = msg?.params?.arguments?.action === 'rebuild' ? 'rebuild' : 'read';
      const indexPath = path.join(VAULT, '00-System', 'INDEX.md');
      if (action === 'rebuild' || !fs.existsSync(indexPath)) {
        return withWriteLock(() => dispatch(msg));
      }
      return withReadLock(() => dispatch(msg));
    }
    if (READ_TOOLS.has(name)) return withReadLock(() => dispatch(msg));
  }
  return dispatch(msg);
}
process.stdin.setEncoding('utf8');
process.stdin.on('error', (err) => {
  process.stderr.write(`[memory-mcp-server] stdin error: ${err?.message || err}\n`);
});
const handleLine = (line) => {
  if (!line) return;
  if (Buffer.byteLength(line, 'utf8') > MAX_STDIN_BYTES) {
    sendError(null, -32600, 'Invalid Request: message exceeds 16 MiB limit');
    return;
  }
  let msg;
  try { msg = JSON.parse(line); } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  // Node drains queued stdout and child-process handles after stdin EOF.
  scheduleDispatch(msg).catch(err => sendError(msg.id, -32603, err.message));
};
process.stdin.on('data', (chunk) => {
  if (discardingOversized) {
    const nl = chunk.indexOf('\n');
    if (nl < 0) return;
    discardingOversized = false;
    buf = chunk.slice(nl + 1);
  } else {
    buf += chunk;
  }
  while (true) {
    const nl = buf.indexOf('\n');
    if (nl < 0) {
      if (Buffer.byteLength(buf, 'utf8') > MAX_STDIN_BYTES) {
        buf = '';
        discardingOversized = true;
        sendError(null, -32600, 'Invalid Request: message exceeds 16 MiB limit');
      }
      break;
    }
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    handleLine(line);
  }
});
process.stdin.on('end', () => {
  if (!discardingOversized && buf.trim()) {
    handleLine(buf.trim());
  }
});
