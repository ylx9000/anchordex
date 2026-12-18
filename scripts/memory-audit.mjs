#!/usr/bin/env node
// memory-audit.mjs — Deterministic credibility audit & coverage summary
import fs from 'node:fs';
import path from 'node:path';
import { CACHE_DIR, scanVault, localStamp, localDay, writeFileAtomic, parseIntParam } from './memory-lib.mjs';

const ARGV = process.argv.slice(2);
const arg = (n, d) => { const i = ARGV.indexOf(n); return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : d; };
const WRITE = ARGV.includes('--write');
const AS_JSON = ARGV.includes('--json');
const OUT = arg('--out', '');
const TOP = parseIntParam(arg('--top', ''), 20);
const STALE = parseIntParam(arg('--stale-days', ''), 60);
const ENV = parseIntParam(arg('--env-days', ''), 30);

const r = scanVault({ staleDays: STALE, envDays: ENV });
const cards = r.cards;
const activeCards = cards.filter((c) => !c.isRetired);
const retiredCards = cards.filter((c) => c.isRetired);
const t1 = cards.filter((c) => c.tier === 1);
const t2 = cards.filter((c) => c.tier === 2);
const t3 = cards.filter((c) => c.tier === 3);
const codes = Object.create(null);
for (const c of cards) for (const f of c.flags) codes[f.code] = (codes[f.code] || 0) + 1;

const cov = {
  applies_when: activeCards.filter((c) => c.appliesWhen).length,
  verified_at: activeCards.filter((c) => c.verifiedAt).length,
  evidence: activeCards.filter((c) => c.evidence).length,
  retired: retiredCards.length,
};

const stamp = localStamp();
if (AS_JSON) {
  const jsonText = JSON.stringify({
    generatedAt: stamp, scanned: cards.length, active: activeCards.length, retired: retiredCards.length,
    daily: r.daily, archive: r.noise, coverage: cov,
    tiers: { star1: t1.length, star2: t2.length, star3: t3.length }, codes,
    cards: cards.map((c) => ({ rel: c.rel, tier: c.tier, status: c.status, updated: c.updated, verifiedAt: c.verifiedAt, flags: c.flags.map((f) => f.code) })),
  }, null, 1);
  if (OUT || WRITE) {
    const dst = OUT || path.join(CACHE_DIR, 'audit-' + localDay().replace(/-/g, '') + '.json');
    writeFileAtomic(dst, jsonText + '\n');
  }
  console.log(jsonText);
  process.exitCode = t1.length ? 1 : 0;
} else {
  const L = [
    '# Memory Vault Audit Report',
    '',
    `> Generated: ${stamp}`,
    `Cards: ${cards.length} (active ${activeCards.length}, retired ${retiredCards.length}) | Tiers: ★3=${t3.length} ★2=${t2.length} ★1=${t1.length}`,
    `Coverage (active): applies_when=${cov.applies_when}/${activeCards.length}, verified_at=${cov.verified_at}, evidence=${cov.evidence}`,
    '',
  ];
  if (t1.length) {
    L.push('## Critical (★1)');
    for (const c of t1) L.push(`- \`${c.rel}\` [${c.status}] ${c.flags.filter((f) => f.sev === 'red').map((f) => f.code).join('+')}`);
    L.push('');
  }
  if (t2.length) {
    L.push(`## Warnings (★2, top ${Math.min(TOP, t2.length)}/${t2.length})`);
    for (const c of t2.slice(0, TOP)) L.push(`- \`${c.rel}\` ${c.flags.filter((f) => f.sev === 'warn').map((f) => f.code).join('+')}`);
    L.push('');
  }

  const text = L.join('\n');
  if (OUT || WRITE) {
    const dst = OUT || path.join(CACHE_DIR, 'audit-' + localDay().replace(/-/g, '') + '.md');
    writeFileAtomic(dst, text);
    console.log(`AUDIT_WRITTEN: ${dst} (★1=${t1.length} ★2=${t2.length} ★3=${t3.length})`);
  } else {
    console.log(text);
  }
  process.exitCode = t1.length ? 1 : 0;
}
