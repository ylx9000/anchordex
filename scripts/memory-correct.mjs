#!/usr/bin/env node
// memory-correct.mjs — Immutable card correction & supersession tool (prepends dated correction block, preserves original body)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VAULT, BACKUP_ROOT, parseCard, localDay, writeFileAtomic, isMainModule, safeResolveRel } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARGV = process.argv.slice(2);
let DRY = false;
let REBUILD = false;
let LIST = false;
let VERIFY_NOW = false;
let SUPERSEDE_RAW = '';
let CLAIM = '';
let ACTUAL = '';
let CMD = '';
let DATE = localDay(new Date());
let TARGET = '';

for (let i = 0; i < ARGV.length; i++) {
  const a = ARGV[i];
  if (a === '--dry') DRY = true;
  else if (a === '--rebuild') REBUILD = true;
  else if (a === '--list') LIST = true;
  else if (a === '--verify') VERIFY_NOW = true;
  else if (a === '--supersede' && i + 1 < ARGV.length) SUPERSEDE_RAW = ARGV[++i];
  else if (a === '--claim' && i + 1 < ARGV.length) CLAIM = ARGV[++i];
  else if (a === '--actual' && i + 1 < ARGV.length) ACTUAL = ARGV[++i];
  else if (a === '--cmd' && i + 1 < ARGV.length) CMD = ARGV[++i];
  else if (a === '--date' && i + 1 < ARGV.length) DATE = ARGV[++i];
  else if (a === '--' && i + 1 < ARGV.length && !TARGET) TARGET = ARGV[++i];
  else if (!a.startsWith('--') && !TARGET) TARGET = a;
}

const isFence = (t) => t.startsWith('```') || t.startsWith('~~~');

export function buildInsertion(ls, blockLines) {
  const hasCorr = (x) => String(x).trim().startsWith('>') && /(实测更正|CORRECTION)/.test(String(x));
  let h = 0, inFence = false, found = false;
  for (; h < ls.length; h++) {
    const t = String(ls[h] || '').replace(/\r$/, '');
    if (isFence(t.trim())) { inFence = !inFence; continue; }
    if (!inFence && /^\uFEFF?#/.test(t)) { found = true; break; }
  }
  const hasHeading = found;
  let topEnd = -1;
  if (hasHeading) {
    let i = h + 1;
    while (i < ls.length && String(ls[i] || '').trim() === '') i++;
    const startBlock = i;
    while (i < ls.length && String(ls[i] || '').trim().startsWith('>')) i++;
    if (i > startBlock) topEnd = i;
  }

  let insertAt;
  if (topEnd >= 0) insertAt = topEnd;
  else if (hasHeading) {
    insertAt = h + 1;
    while (insertAt < ls.length && String(ls[insertAt] || '').trim() === '') insertAt++;
  } else {
    let last = -1;
    for (let i = 0; i < ls.length; i++) if (hasCorr(ls[i])) last = i;
    if (last >= 0) {
      let e = last;
      while (e < ls.length - 1 && String(ls[e + 1] || '').trim().startsWith('>')) e++;
      insertAt = e + 1;
    } else {
      insertAt = 0;
      while (insertAt < ls.length && String(ls[insertAt] || '').trim() === '') insertAt++;
    }
  }

  const needBlankBefore = insertAt === 0 ? false : String(ls[insertAt - 1] || '').trim() !== '';
  const nextLine = ls[insertAt];
  const needBlankAfter = nextLine !== undefined && String(nextLine).trim() !== '' && !String(nextLine).trim().startsWith('>');
  const items = [];
  if (needBlankBefore) items.push('');
  for (const b of blockLines) items.push(b);
  if (needBlankAfter) items.push('');

  const out = ls.slice();
  out.splice(insertAt, 0, ...items);
  return { ls: out, insertAt, needBlankBefore, needBlankAfter };
}

function upsertFmField(fmText, key, val, nl) {
  const lines = fmText.split(/\r?\n/);
  const re = new RegExp('^' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:');
  let hit = false;
  for (let i = 1; i < lines.length - 1; i++) {
    if (re.test(lines[i])) { lines[i] = key + ': ' + val; hit = true; break; }
  }
  if (!hit && lines.length >= 2) lines.splice(lines.length - 1, 0, key + ': ' + val);
  return lines.join(nl);
}

if (isMainModule(import.meta.url)) {
  if (!TARGET) {
    console.log('Usage: node memory-correct.mjs <card-rel-path> --claim "..." --actual "..." [--cmd "..."] [--supersede <new-card>] [--verify] [--dry] [--rebuild]');
    process.exit(2);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(DATE)) {
    console.error('Invalid --date value (expected YYYY-MM-DD): ' + DATE);
    process.exit(2);
  }
  let rel, abs;
  try {
    ({ norm: rel, abs } = safeResolveRel(TARGET));
  } catch (e) {
    console.error(e.message || String(e));
    process.exit(2);
  }
  if (!fs.existsSync(abs)) { console.error('Card not found: ' + abs); process.exit(2); }
  const beforeRaw = fs.readFileSync(abs, 'utf8');
  const before = beforeRaw.replace(/^\uFEFF/, '');

  if (LIST) {
    const hits = before.split(/\r?\n/).filter((l) => /(实测更正|CORRECTION)/.test(l));
    console.log(`${rel}: ${hits.length} correction blocks`);
    for (const h of hits) console.log('  ' + h.slice(0, 180));
    process.exit(0);
  }

  let supRel = '';
  if (SUPERSEDE_RAW) {
    let supAbs;
    try {
      ({ norm: supRel, abs: supAbs } = safeResolveRel(SUPERSEDE_RAW));
    } catch (e) {
      console.error(e.message || String(e));
      process.exit(2);
    }
    if (!fs.existsSync(supAbs)) {
      console.error('Superseded target missing: ' + supAbs);
      process.exit(2);
    }
    if (!CLAIM) CLAIM = 'active / current';
    if (!ACTUAL) ACTUAL = `Superseded by ${supRel} (status: superseded)`;
  }

  if (!CLAIM || !ACTUAL) {
    console.error('Both --claim and --actual (or --supersede) are required.');
    process.exit(2);
  }

  const p = parseCard(before);
  const nl = before.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const flatArg = (s) => String(s).replace(/\r?\n/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const wrapCode = (s) => {
    const text = String(s || '');
    let maxRun = 0;
    for (const m of text.matchAll(/`+/g)) if (m[0].length > maxRun) maxRun = m[0].length;
    const fence = '`'.repeat(maxRun + 1);
    const pad = (text.startsWith('`') || text.endsWith('`')) ? ' ' : '';
    return `${fence}${pad}${text}${pad}${fence}`;
  };
  const blockLines = [
    `> **${DATE} CORRECTION**: Claim "${flatArg(CLAIM)}" -> Verified "${flatArg(ACTUAL)}".`,
    `> Verification cmd: ${wrapCode(flatArg(CMD) || 'memory-verify.mjs')}`,
    '> Original text preserved below without deletion.',
  ];

  const ins = buildInsertion(p.body.split(/\r?\n/), blockLines);
  let newFm = p.raw;
  if (newFm.length > 0) {
    newFm = upsertFmField(newFm, 'updated', DATE, nl);
    if (VERIFY_NOW) newFm = upsertFmField(newFm, 'verified_at', DATE, nl);
    if (supRel) {
      newFm = upsertFmField(newFm, 'status', 'superseded', nl);
      newFm = upsertFmField(newFm, 'superseded_by', supRel, nl);
      newFm = upsertFmField(newFm, 'superseded_at', DATE, nl);
    }
  } else if (supRel || VERIFY_NOW) {
    const minFm = ['---', `updated: ${DATE}`];
    if (VERIFY_NOW) minFm.push(`verified_at: ${DATE}`);
    if (supRel) {
      minFm.push('status: superseded');
      minFm.push(`superseded_by: ${supRel}`);
      minFm.push(`superseded_at: ${DATE}`);
    }
    minFm.push('---');
    newFm = minFm.join(nl);
  }

  let out = newFm + ins.ls.join(nl);
  if (newFm.length > 0) {
    let tail = out.slice(newFm.length);
    if (tail && !(tail.startsWith('\n') || tail.startsWith('\r\n'))) out = out.slice(0, newFm.length) + nl + tail;
    tail = out.slice(newFm.length);
    if (tail.startsWith(nl) && !tail.startsWith(nl + nl)) out = out.slice(0, newFm.length) + nl + tail;
  }

  const bkDir = path.join(BACKUP_ROOT, `correct-${DATE}-${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  if (!DRY) {
    fs.mkdirSync(bkDir, { recursive: true });
    fs.writeFileSync(path.join(bkDir, path.basename(abs)), beforeRaw, 'utf8');
    writeFileAtomic(abs, out);
  }
  console.log(`CORRECTED: ${rel} (line ${ins.insertAt + 1}${supRel ? ', superseded -> ' + supRel : ''})`);
  if (REBUILD && !DRY) {
    execFileSync(process.execPath, [path.join(HERE, 'memory-index.mjs'), '--write'], { stdio: 'inherit' });
  }
}
