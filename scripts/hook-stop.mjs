#!/usr/bin/env node
// hook-stop.mjs — Validates touched & git-delta vault cards; commits baseline only when 0 issues
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VAULT, isVaultCard, parseCard, localDay, normalizeConvId, safeResolveRel, writeFileAtomic } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.join(PLUGIN_ROOT, '.state');

const allowStop = () => process.stdout.write('{}');

function parseBaseline(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.files && typeof raw.files === 'object') {
    return { startedAt: Number(raw.startedAt || 0), files: raw.files };
  }
  return { startedAt: 0, files: raw };
}

function probeGitNewOrChanged(convId, postToolSet) {
  const found = [];
  if (!convId) return { found, baseFile: '', baseline: null, currentDirty: null };
  const baseFile = path.join(STATE_DIR, `base-${convId}.json`);
  let rawBase = null;
  try { rawBase = JSON.parse(fs.readFileSync(baseFile, 'utf8')); } catch {}
  const baseline = parseBaseline(rawBase);
  if (!baseline) return { found, baseFile, baseline: null, currentDirty: null };

  const currentDirty = Object.create(null);
  try {
    const out = execFileSync('git', ['-C', VAULT, 'status', '--porcelain', '-uall'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      let rel = line.slice(3).trim();
      if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
      rel = rel.replace(/^"|"$/g, '').replace(/\\/g, '/');
      if (!isVaultCard(rel)) continue;
      let abs;
      try { ({ abs } = safeResolveRel(rel, VAULT)); } catch { continue; }
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(abs).mtimeMs; } catch { continue; }
      currentDirty[rel] = mtimeMs;

      const hasPrev = Object.prototype.hasOwnProperty.call(baseline.files, rel);
      const changed = !hasPrev || Math.abs(mtimeMs - Number(baseline.files[rel] || 0)) > 5;
      if (!changed) continue;
      if (!postToolSet.has(rel) && baseline.startedAt > 0 && mtimeMs < baseline.startedAt - 1000) continue;
      found.push(rel);
    }
  } catch {
    return { found, baseFile, baseline, currentDirty: null };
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

  const postToolSet = new Set(postToolTouched);
  const gitProbe = probeGitNewOrChanged(convId, postToolSet);
  const gitChanged = gitProbe.found;
  const gitOnlySet = new Set(gitChanged.filter((r) => !postToolSet.has(r)));

  const touched = [...postToolTouched];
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
  const today = localDay();
  const verifyTargets = [];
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
    const isNewToday = String(fm.created || '').slice(0, 10) === today;
    if (isNewToday && !isRetired && !/^00-System\//.test(rel) && !String(fm.applies_when || '').trim()) {
      issues.push(`${rel}${srcTag(rel)} created today without required applies_when`);
      issueRels.add(rel);
      continue;
    }
    verifyTargets.push(rel);
  }

  if (verifyTargets.length > 0 && verifyTargets.length <= 6) {
    for (const rel of verifyTargets) {
      try {
        execFileSync(process.execPath, [path.join(HERE, 'memory-verify.mjs'), '--json', '--', rel], {
          windowsHide: true,
          timeout: 15000,
          stdio: 'ignore',
        });
      } catch {
        issues.push(`${rel}${srcTag(rel)} failed memory-verify`);
        issueRels.add(rel);
      }
    }
  } else if (verifyTargets.length > 6) {
    const targetSet = new Set(verifyTargets);
    try {
      execFileSync(process.execPath, [path.join(HERE, 'memory-verify.mjs'), '--all', '--json'], {
        windowsHide: true,
        timeout: 12000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (e) {
      try {
        const parsedAll = JSON.parse(String(e.stdout || ''));
        for (const row of (parsedAll.cards || [])) {
          if (row && targetSet.has(row.rel)) {
            issues.push(`${row.rel}${srcTag(row.rel)} failed memory-verify`);
            issueRels.add(row.rel);
          }
        }
      } catch {
        issues.push(`${verifyTargets.length} modified cards failed batch verify`);
        for (const rel of verifyTargets) issueRels.add(rel);
      }
    }
  }

  if (issues.length > 0) {
    const remainingPost = postToolTouched.filter((r) => issueRels.has(r));
    if (remainingPost.length > 0) {
      try {
        writeFileAtomic(stateFile, JSON.stringify(remainingPost));
      } catch {}
    } else if (fs.existsSync(stateFile)) {
      try { fs.unlinkSync(stateFile); } catch {}
    }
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

  if (fs.existsSync(stateFile)) {
    try { fs.unlinkSync(stateFile); } catch {}
  }

  if (touched.length > 0) {
    try {
      execFileSync(process.execPath, [path.join(HERE, 'memory-index.mjs'), '--write'], {
        windowsHide: true,
        timeout: 15000,
        stdio: 'ignore',
      });
    } catch {}
  }

  if (gitProbe.baseline && gitProbe.currentDirty) {
    try {
      writeFileAtomic(gitProbe.baseFile, JSON.stringify({ startedAt: gitProbe.baseline.startedAt || Date.now(), files: gitProbe.currentDirty }));
    } catch {}
  }

  allowStop();
}

main().catch(() => allowStop());
