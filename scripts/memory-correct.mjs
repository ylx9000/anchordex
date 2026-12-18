#!/usr/bin/env node
// memory-correct.mjs — Immutable card correction & supersession tool (prepends dated correction block, preserves original body)
import fs from 'node:fs';
import path from 'node:path';
import { withVaultLock } from './vault-lock.mjs';
import { verifyCandidate } from './memory-verify.mjs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isVaultCard, BACKUP_ROOT, parseCard, localDay, writeFileAtomic, isMainModule, safeResolveRel } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARGV = process.argv.slice(2);
let DRY = false;
let JSON_OUTPUT = false;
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
  if (['--claim', '--actual', '--cmd', '--date', '--supersede'].includes(a) &&
      ['--dry', '--dry-run', '--rebuild', '--verify', '--list', '--json'].includes(ARGV[i + 1])) {
    throw new Error('Missing value for ' + a);
  }
  if (a === '--json') JSON_OUTPUT = true;
  else if (a === '--dry' || a === '--dry-run') DRY = true;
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
  else if (isMainModule(import.meta.url)) {
    console.error('Unknown argument or missing value: ' + a);
    process.exit(2);
  }
}

const isFence = (t) => t.startsWith('```') || t.startsWith('~~~');

export function buildInsertion(ls, blockLines) {
  let h = 0, inFence = false, found = false;
  for (; h < ls.length; h++) {
    const t = String(ls[h] || '').replace(/\r$/, '');
    if (isFence(t.trim())) { inFence = !inFence; continue; }
    if (!inFence && /^\uFEFF?#/.test(t)) { found = true; break; }
  }
  let insertAt = found ? h + 1 : 0;
  while (insertAt < ls.length && !ls[insertAt].trim()) insertAt++;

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

function correct() {
  if (!TARGET) throw new Error('Expected <card-rel-path> --claim "..." --actual "..." or --supersede <card>');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(DATE) || !Number.isFinite(Date.parse(DATE)) ||
      new Date(DATE).toISOString().slice(0, 10) !== DATE) throw new Error('Invalid --date: ' + DATE);
  const { norm: rel, abs } = safeResolveRel(TARGET);
  if (!isVaultCard(rel)) throw new Error('Expected a Markdown card: ' + rel);
  if (!fs.existsSync(abs)) throw new Error('Card not found: ' + rel);
  const beforeRaw = fs.readFileSync(abs, 'utf8');
  const before = beforeRaw.replace(/^\uFEFF/, '');

  if (LIST) {
    const hits = before.split(/\r?\n/).filter((l) => /(实测更正|CORRECTION)/.test(l));
    console.log(`${rel}: ${hits.length} correction blocks`);
    for (const h of hits) console.log('  ' + h.slice(0, 180));
    return;
  }

  let supRel = '';
  if (SUPERSEDE_RAW) {
    supRel = safeResolveRel(SUPERSEDE_RAW).norm;
    if (!CLAIM) CLAIM = 'active / current';
    if (!ACTUAL) ACTUAL = `Superseded by ${supRel} (status: superseded)`;
  }

  if (!CLAIM.trim() || !ACTUAL.trim()) {
    throw new Error('Both --claim and --actual (or --supersede) are required.');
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
    if (p.fm.status === 'draft') newFm = newFm.replace(/^verified_at[ \t]*:.*\r?\n/gm, '');
    if (VERIFY_NOW && p.fm.status !== 'draft') newFm = upsertFmField(newFm, 'verified_at', DATE, nl);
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

  const report = verifyCandidate(rel, out);
  if (report.fail.length) {
    if (!JSON_OUTPUT) throw new Error(report.fail.map(f => f.msg).join(' | '));
    console.log(JSON.stringify({ committed: false, verify: report }));
    process.exitCode = 1;
    return;
  }
  const bkDir = path.join(BACKUP_ROOT, `correct-${DATE}-${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  if (!DRY) {
    fs.mkdirSync(bkDir, { recursive: true });
    fs.writeFileSync(path.join(bkDir, path.basename(abs)), beforeRaw, 'utf8');
    writeFileAtomic(abs, out);
  }
  const output = `${DRY ? 'PREVIEW' : 'CORRECTED'}: ${rel} (line ${ins.insertAt + 1}${supRel ? ', superseded -> ' + supRel : ''})`;
  console.log(JSON_OUTPUT ? JSON.stringify({ committed: !DRY, output, verify: report }) : output);
}

if (isMainModule(import.meta.url)) {
  try {
    if (DRY || LIST) correct();
    else withVaultLock(correct);
    if (REBUILD && !DRY && !LIST && !process.exitCode) {
      execFileSync(process.execPath, [path.join(HERE, 'memory-index.mjs'), '--write'], { stdio: 'inherit' });
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
