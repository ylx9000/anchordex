#!/usr/bin/env node
// hook-stop.mjs — Validates touched & git-delta vault cards; commits baseline only when 0 issues
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { STATE_DIR, dirtyCards } from './hook-state.mjs';
import { verifyTargets } from './memory-verify.mjs';
import { VAULT, isVaultCard, parseCard, normalizeConvId, safeResolveRel, writeFileAtomic } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const allowStop = () => process.stdout.write('{}');

function parseBaseline(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.files && typeof raw.files === 'object') {
    return { startedAt: Number(raw.startedAt || 0), files: raw.files };
  }
  return { startedAt: 0, files: raw };
}

function probeGitNewOrChanged(convId) {
  const found = [];
  if (!convId) return { found, baseFile: '', baseline: null, currentDirty: null };
  const baseFile = path.join(STATE_DIR, `base-${convId}.json`);
  let rawBase = null;
  try { rawBase = JSON.parse(fs.readFileSync(baseFile, 'utf8')); } catch {}
  const baseline = parseBaseline(rawBase);
  if (!baseline) return { found, baseFile, baseline: null, currentDirty: null };

  const currentDirty = dirtyCards();
  for (const rel of new Set([...Object.keys(baseline.files), ...Object.keys(currentDirty)])) {
    if (currentDirty[rel] !== baseline.files[rel]) found.push(rel);
  }
  return { found, baseFile, baseline, currentDirty };
}

async function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}

  const isClaude = process.argv.includes('--claude') ||
    (!input.conversationId && !input.hookEventName && input.continuationActive === undefined &&
      Boolean(input.session_id || input.hook_event_name || input.stop_hook_active !== undefined));

  if (
    input.continuationActive === true ||
    input.stop_hook_active === true ||
    (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') ||
    /[\\/]subagents[\\/]/i.test(String(input.transcriptPath || input.transcript_path || ''))
  ) {
    return allowStop();
  }

  const convId = normalizeConvId(input.conversationId || input.session_id);

  const stateFile = path.join(STATE_DIR, `${convId}.json`);
  let postToolTouched = [];
  if (fs.existsSync(stateFile)) {
    try { postToolTouched = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  }
  if (!Array.isArray(postToolTouched)) postToolTouched = [];

  const pendingDir = path.join(STATE_DIR, 'pending', convId);
  const events = fs.existsSync(pendingDir) ? fs.readdirSync(pendingDir)
    .filter(name => name.endsWith('.json')).map(name => path.join(pendingDir, name)) : [];
  const postToolSet = new Set(postToolTouched);
  for (const event of events) postToolSet.add(JSON.parse(fs.readFileSync(event, 'utf8')));
  let gitProbe;
  try { gitProbe = probeGitNewOrChanged(convId); } catch {
    gitProbe = { found: [], currentDirty: null };
  }
  const gitChanged = gitProbe.found;
  const gitOnlySet = new Set(gitChanged.filter((r) => !postToolSet.has(r)));

  const touched = [...postToolSet];
  for (const r of gitChanged) if (!touched.includes(r)) touched.push(r);

  if (touched.length === 0) {
    if (gitProbe.baseline && gitProbe.currentDirty) {
      try {
        writeFileAtomic(gitProbe.baseFile, JSON.stringify({ startedAt: gitProbe.baseline.startedAt || Date.now(), files: gitProbe.currentDirty }));
      } catch {}
    }
    return allowStop();
  }

  for (const rel of gitChanged) {
    let abs;
    try { ({ abs } = safeResolveRel(rel, VAULT)); } catch { continue; }
    try {
      const buf = fs.readFileSync(abs);
      if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
        writeFileAtomic(abs, buf.subarray(3));
        if (gitProbe.currentDirty) {
          try { gitProbe.currentDirty[rel] = fs.statSync(abs).mtimeMs; } catch {}
        }
      }
    } catch {}
  }

  const issues = [];
  const issueRels = new Set();
  const targets = [];
  const srcTag = (rel) => (gitOnlySet.has(rel) ? ' [git-delta]' : '');

  for (const rel of touched) {
    let abs;
    try { ({ abs } = safeResolveRel(rel, VAULT)); } catch { continue; }
    if (!fs.existsSync(abs) || !isVaultCard(rel)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    const parsed = parseCard(text);
    if (!parsed.fm) {
      issues.push(`${rel}${srcTag(rel)} missing YAML frontmatter`);
      issueRels.add(rel);
      continue;
    }
    const fm = parsed.fm;
    const isRetired = (fm.status === 'superseded' || fm.status === 'reverted');
    if (!isRetired && !String(fm.applies_when || '').trim()) {
      issues.push(`${rel}${srcTag(rel)} missing required applies_when`);
      issueRels.add(rel);
      continue;
    }
    targets.push(rel);
  }

  if (targets.length) {
    for (const { rel, fail } of verifyTargets(targets)) {
      if (!fail.length) continue;
      issues.push(`${rel}${srcTag(rel)} failed memory-verify: ${fail[0].msg}`);
      issueRels.add(rel);
    }
  }

  if (issues.length > 0) {
    if (gitProbe.baseline && gitProbe.currentDirty) {
      const partialFiles = Object.assign(Object.create(null), gitProbe.baseline.files);
      for (const [rel, mt] of Object.entries(gitProbe.currentDirty)) {
        if (!issueRels.has(rel)) partialFiles[rel] = mt;
      }
      try {
        writeFileAtomic(gitProbe.baseFile, JSON.stringify({ startedAt: gitProbe.baseline.startedAt || Date.now(), files: partialFiles }));
      } catch {}
    }
    process.stdout.write(JSON.stringify({
      decision: isClaude ? 'block' : 'continue',
      reason: 'Vault cards modified in this turn have validation issues: ' + issues.join('; ') + '. Fix with memory_verify / memory_write.',
    }));
    return;
  }

  try {
    execFileSync(process.execPath, [path.join(HERE, 'memory-index.mjs'), '--write'], {
      windowsHide: true, timeout: 12000, stdio: 'ignore',
    });
  } catch {
    process.stdout.write(JSON.stringify({
      decision: isClaude ? 'block' : 'continue',
      reason: 'Vault index rebuild failed. Pending changes retained. Retry after fixing the index destination.',
    }));
    return;
  }

  for (const event of events) fs.rmSync(event, { force: true });
  fs.rmSync(stateFile, { force: true });
  if (gitProbe.baseline && gitProbe.currentDirty) {
    try {
      writeFileAtomic(gitProbe.baseFile, JSON.stringify({ startedAt: gitProbe.baseline.startedAt || Date.now(), files: gitProbe.currentDirty }));
    } catch {}
  }

  allowStop();
}

main().catch(() => allowStop());
