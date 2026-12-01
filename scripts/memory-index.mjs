#!/usr/bin/env node
// memory-index.mjs — Scans VAULT and builds 00-System/INDEX.md, INDEX-full.md, and single-file search cache
// Usage: node memory-index.mjs [--write]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  auditCard,
  walk,
  parseCard,
  firstLine,
  localStamp,
  localDay,
  VAULT,
  CACHE_FILE,
  isSystemArtifact,
  writeFileAtomic,
  collectVaultDirs,
  NOISE_RE,
  DAILY_RE,
} from './memory-lib.mjs';
import { expandSearchTerms, loadTaxonomy, buildTagVocab, CJK_TAG_RE } from './memory-search.mjs';

const STALE_DAYS = 60, ENV_DAYS = 30;
const OUT = path.join(VAULT, '00-System', 'INDEX.md');
const OUT_FULL = path.join(VAULT, '00-System', 'INDEX-full.md');
const ROUTES_JSON = path.join(VAULT, '00-System', 'routes.json');
const INIT = process.argv.includes('--init');
const WRITE = process.argv.includes('--write') || INIT;

if (INIT || (WRITE && !fs.existsSync(path.join(VAULT, '00-System')))) {
  const SKELETON_DIRS = ['00-System', '02-Projects', '03-Knowledge', '07-Tools', '08-Mistakes', '10-Env', '20-Relation'];
  for (const d of SKELETON_DIRS) fs.mkdirSync(path.join(VAULT, d), { recursive: true });
  const specDst = path.join(VAULT, '00-System', 'memory-vault-card-format.md');
  if (!fs.existsSync(specDst)) {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const candidates = [
      path.join(repoRoot, 'templates', 'vault', '00-System', 'memory-vault-card-format.md'),
      path.join(repoRoot, 'references', 'card-format.md'),
      path.join(repoRoot, 'skills', 'memory-vault', 'references', 'card-format.md'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) { fs.copyFileSync(c, specDst); break; }
    }
  }
}

const DIR_ORDER = ['00-System', '02-Projects', '03-Knowledge', '04-Content', '05-Prompts', '06-Business', '07-Tools', '08-Mistakes', '10-Env', '20-Relation'];
const DIR_DESC = {
  '00-System': 'Daily notes & vault specs',
  '02-Projects': 'Project architecture, runbooks & rollbacks',
  '03-Knowledge': 'Domain knowledge & internals',
  '04-Content': 'Archived raw captures',
  '05-Prompts': 'Prompts & QA checklists',
  '06-Business': 'Operations & business notes',
  '07-Tools': 'Tools, CLI flags & integrations',
  '08-Mistakes': 'Pitfalls (Symptom -> Root Cause -> Fix)',
  '10-Env': 'Local environment & hardware facts',
  '20-Relation': 'Collaboration preferences & contracts',
};

const DEFAULT_ROUTES = [
  ['Writing, verifying, correcting, or archiving memory cards', '00-System/memory-vault-card-format.md', 'On demand · format & rules'],
];

function loadRoutes() {
  try {
    const raw = fs.readFileSync(ROUTES_JSON, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((r) => Array.isArray(r) && r.length >= 2)
        .map((r) => [String(r[0]), String(r[1]), String(r[2] || 'On demand')]);
    }
  } catch {}
  return DEFAULT_ROUTES;
}

const files = walk(VAULT, []);
const rows = [];
const cacheCards = [];
let noise = 0, noFm = 0, daily = 0;

for (const f of files) {
  const base = path.basename(f);
  const rel = path.relative(VAULT, f).replace(/\\/g, '/');
  if (isSystemArtifact(rel)) continue;
  if (NOISE_RE.test(base)) { noise++; continue; }
  if (DAILY_RE.test(base)) { daily++; continue; }
  let text = '';
  try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
  const pcard = parseCard(text);
  const fm = pcard.fm;
  if (!fm) noFm++;
  const st = fs.statSync(f);
  const dir = rel.indexOf('/') >= 0 ? rel.split('/')[0] : '(root)';
  const au = auditCard(rel, text, st.mtimeMs, { staleDays: STALE_DAYS, envDays: ENV_DAYS, vault: VAULT });
  const desc = firstLine(pcard.body);
  const updated = (fm && fm.updated) ? String(fm.updated).slice(0, 10) : localDay(st.mtime);

  rows.push({
    dir, rel, base,
    title: au.title,
    tags: au.tags,
    status: !fm ? '(no frontmatter)' : (fm.status ? String(fm.status) : '(no status)'),
    updated,
    desc, tier: au.tier, flags: au.flags,
    appliesWhen: au.appliesWhen, verifiedAt: au.verifiedAt,
    supersededBy: au.supersededBy, supersededAt: au.supersededAt, isRetired: au.isRetired, isArchived: au.isArchived,
  });

  if (WRITE) {
    cacheCards.push({
      rel,
      mtimeMs: st.mtimeMs,
      size: st.size,
      title: au.title,
      kind: (fm && fm.kind) ? String(fm.kind).trim().toLowerCase() : '',
      status: au.status,
      tier: au.tier,
      isRetired: au.isRetired,
      isArchived: au.isArchived,
      tags: au.tags,
      appliesWhen: au.appliesWhen,
      notWhen: au.notWhen,
      verifiedAt: au.verifiedAt,
      supersededBy: au.supersededBy,
      updated,
      snippetBase: desc,
      bodyLower: pcard.body.replace(/\r\n/g, '\n').toLowerCase(),
    });
  }
}

rows.sort((a, b) => (DIR_ORDER.indexOf(a.dir) - DIR_ORDER.indexOf(b.dir)) || b.updated.localeCompare(a.updated));
const activeRows = rows.filter((r) => !r.isRetired);
const retiredRows = rows.filter((r) => r.isRetired);
const appliesCount = activeRows.filter((r) => r.appliesWhen).length;

const byDir = Object.create(null);
for (const r of activeRows) (byDir[r.dir] = byDir[r.dir] || []).push(r);

const Q = '\u0060';
const L = [];
L.push('# Memory Vault Index'); L.push('');
L.push('> Generated index of curated memory cards. Search before starting unfamiliar tasks.');
L.push('> Rebuild: ' + Q + 'node <skill>/scripts/memory-index.mjs --write' + Q + ' (auto-run by MCP `memory_write`).');
L.push('> Card format spec: ' + Q + '00-System/memory-vault-card-format.md' + Q + ' (YAML frontmatter + `applies_when` required).');
L.push('');
L.push('Generated: ' + localStamp() + '  **Cards: ' + rows.length + '** (active ' + activeRows.length + ' · retired ' + retiredRows.length + ' · `applies_when` ' + appliesCount + '/' + activeRows.length + ')  Daily: ' + daily + (noFm ? '  **' + noFm + ' missing frontmatter**' : ''));
const t1n = rows.filter((r) => r.tier === 1).length, t2n = rows.filter((r) => r.tier === 2).length;
L.push('Credibility tiers: ★★★ ' + (rows.length - t1n - t2n) + '  ★★ ' + t2n + '  ★ ' + t1n);
L.push('');

const ROUTE = loadRoutes();
L.push('## Quick Routes (generated from `00-System/routes.json` & defaults)'); L.push('');
L.push('| Task / Symptom | Read First | Trigger |'); L.push('|---|---|---|');
for (const r of ROUTE) L.push('| ' + r[0] + ' | ' + Q + r[1] + Q + ' | ' + r[2] + ' |');
L.push('');

const routeText = ROUTE.map((r) => r[1]).join('\n');
const autoRecent = activeRows
  .filter((r) => !r.isArchived && r.tier === 3 && r.status === 'approved' && r.appliesWhen && r.dir !== '00-System' && !routeText.includes(r.rel))
  .sort((a, b) => b.updated.localeCompare(a.updated))
  .slice(0, 8);
if (autoRecent.length) {
  L.push('## Recently Added & Scoped (up to 8)'); L.push('');
  L.push('| Card | Scope (`applies_when`) | Updated |'); L.push('|---|---|---|');
  for (const r of autoRecent) {
    let aw = r.appliesWhen.replace(/\|/g, '/').trim();
    if (aw.length > 72) aw = aw.slice(0, 72).replace(/[、，：；,]+$/, '');
    L.push('| ' + Q + r.rel + Q + ' | ' + aw + ' | ' + r.updated + ' |');
  }
  L.push('');
}

const needFix = rows.filter((r) => r.tier < 3);
const auditBlock = [];
if (needFix.length) {
  auditBlock.push('## Review Before Citing (' + needFix.length + ')');
  auditBlock.push('');
  for (const r of needFix) {
    const why = (r.flags || []).filter((f) => f.sev !== 'info').map((f) => f.code).join('+');
    auditBlock.push('- ' + (r.tier === 1 ? '[RED]' : '[WARN]') + ' ' + Q + r.rel + Q + '  ' + why + '  ' + r.desc.replace(/\|/g, '/').slice(0, 70));
  }
  auditBlock.push('');
  L.push('## Needs Review (' + needFix.length + ', details in INDEX-full.md)');
  L.push('');
  for (const r of needFix.slice(0, 5)) {
    const why = (r.flags || []).filter((f) => f.sev !== 'info').map((f) => f.code).join('+');
    L.push('- ' + (r.tier === 1 ? '[RED]' : '[WARN]') + ' ' + Q + r.rel + Q + '  ' + why);
  }
  if (needFix.length > 5) L.push('- ... ' + (needFix.length - 5) + ' more in ' + Q + '00-System/INDEX-full.md' + Q);
  L.push('');
}

const F = [];
F.push('# Memory Vault Full Catalog'); F.push('');
F.push('> Summary & routes live in `00-System/INDEX.md`.');
F.push('');
for (const dir of DIR_ORDER.concat(Object.keys(byDir).filter((d) => DIR_ORDER.indexOf(d) < 0))) {
  const list = byDir[dir];
  if (!list || !list.length) continue;
  F.push('## ' + dir + ' (' + list.length + ')' + (DIR_DESC[dir] ? ' — ' + DIR_DESC[dir] : '')); F.push('');
  F.push('| Tier | Card | Summary | Tags | Status | Updated |'); F.push('|---|---|---|---|---|---|');
  for (const r of list) {
    const mark = r.tier === 1 ? '★' : (r.tier === 2 ? '★★' : '★★★');
    F.push('| ' + mark + ' | [' + Q + r.base + Q + '](' + r.rel + ') | ' + r.desc.replace(/\|/g, '/').slice(0, 80) + ' | ' + r.tags.slice(0, 5).join(', ') + ' | ' + r.status + ' | ' + r.updated + ' |');
  }
  F.push('');
}

if (retiredRows.length) {
  F.push('## Retired / Superseded (' + retiredRows.length + ', skipped by default search)');
  F.push('');
  F.push('| Status | Card | Superseded By | Date | Title |');
  F.push('|---|---|---|---|---|');
  for (const r of retiredRows) {
    F.push('| ' + r.status + ' | [' + Q + r.base + Q + '](' + r.rel + ') | ' + (r.supersededBy ? Q + r.supersededBy + Q : '(none)') + ' | ' + (r.supersededAt || r.updated) + ' | ' + String(r.title).replace(/\|/g, '/').slice(0, 60) + ' |');
  }
  F.push('');
}

L.push('## Directories (Active)'); L.push('');
L.push('| Directory | Purpose | Cards |'); L.push('|---|---|---|');
for (const dir of DIR_ORDER.concat(Object.keys(byDir).filter((d) => DIR_ORDER.indexOf(d) < 0))) {
  const list = byDir[dir];
  if (!list || !list.length) continue;
  L.push('| ' + dir + ' | ' + (DIR_DESC[dir] || '') + ' | ' + list.length + ' |');
}
L.push('');
L.push('Full catalog: ' + Q + '00-System/INDEX-full.md' + Q);

const text = L.join('\n');
const fullText = F.concat(['', '---', ''], auditBlock).join('\n');

if (WRITE) {
  writeFileAtomic(OUT, text);
  writeFileAtomic(OUT_FULL, fullText);

  const idxSt = fs.statSync(OUT);
  const fullSt = fs.statSync(OUT_FULL);
  let synMtimeMs = 0;
  try { synMtimeMs = fs.statSync(path.join(VAULT, '00-System', 'synonyms.json')).mtimeMs; } catch {}
  const dirMtimes = Object.create(null);
  for (const relDir of collectVaultDirs(VAULT)) {
    const dp = relDir === '.' ? VAULT : path.join(VAULT, relDir.replace(/\//g, path.sep));
    try { dirMtimes[relDir] = fs.statSync(dp).mtimeMs; } catch {}
  }
  const tagFreq = Object.create(null);
  for (const c of cacheCards) {
    if (c.isRetired) continue;
    for (const t of (c.tags || [])) {
      const tl = String(t).trim().toLowerCase();
      if (tl !== '__proto__' && (CJK_TAG_RE.test(tl) || /^[a-z0-9._-]{2,24}$/.test(tl))) {
        tagFreq[tl] = (tagFreq[tl] || 0) + 1;
      }
    }
  }
  const tax = loadTaxonomy();
  const tagVocab = buildTagVocab(tagFreq, activeRows.length || 1);
  for (const c of cacheCards) {
    const nwLow = String(c.notWhen || '').trim().toLowerCase();
    if (nwLow) {
      const parsedNw = expandSearchTerms(nwLow, tagVocab, tax);
      c.notWhenParsed = { words: parsedNw.words, bigrams: parsedNw.bigrams };
    }
  }
  const fpRaw = cacheCards
    .slice()
    .sort((a, b) => a.rel.localeCompare(b.rel))
    .map((c) => `${c.rel}:${Math.round(c.mtimeMs)}:${c.size}`)
    .join('\n');
  const fingerprint = crypto.createHash('sha1').update(fpRaw).digest('hex');
  const cacheObj = {
    schemaVersion: 1,
    generatedAt: localStamp(),
    vault: VAULT,
    cardCount: cacheCards.length,
    activeCount: activeRows.length,
    fingerprint,
    indexMtimeMs: idxSt.mtimeMs,
    indexSize: idxSt.size,
    fullMtimeMs: fullSt.mtimeMs,
    synonymsMtimeMs: synMtimeMs,
    dirMtimes,
    tagFreq,
    cards: cacheCards,
  };
  writeFileAtomic(CACHE_FILE, JSON.stringify(cacheObj));

  console.log(`INDEX_WRITTEN: ${OUT} (${rows.length} cards [active=${activeRows.length}, retired=${retiredRows.length}], cache=${CACHE_FILE})`);
} else {
  console.log(text.slice(0, 3000));
}
