#!/usr/bin/env node
// hook-session-start.mjs — Injects Memory Vault baseline and records initial git dirty baseline
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VAULT, normalizeConvId, safeResolveRel, writeFileAtomic } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.join(PLUGIN_ROOT, '.state');
const INDEX_PATH = path.join(VAULT, '00-System', 'INDEX.md');

function pruneStaleState() {
  try {
    const cutoff = Date.now() - 7 * 86400000;
    for (const f of fs.readdirSync(STATE_DIR)) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(STATE_DIR, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch {}
    }
  } catch {}
}

function captureDirtyBaseline(convId) {
  if (!convId) return;
  try {
    const out = execFileSync('git', ['-C', VAULT, 'status', '--porcelain', '-uall'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const files = Object.create(null);
    for (const line of out.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      let rel = line.slice(3).trim();
      if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
      rel = rel.replace(/^"|"$/g, '').replace(/\\/g, '/');
      if (!rel.endsWith('.md')) continue;
      let abs;
      try { ({ abs } = safeResolveRel(rel, VAULT)); } catch { continue; }
      try { files[rel] = fs.statSync(abs).mtimeMs; } catch { files[rel] = 0; }
    }
    writeFileAtomic(path.join(STATE_DIR, `base-${convId}.json`), JSON.stringify({ startedAt: Date.now(), files }));
  } catch {}
}

function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}

  pruneStaleState();
  const isClaude = process.argv.includes('--claude') ||
    (!input.conversationId && !input.hookEventName && Boolean(input.session_id || input.hook_event_name));
  const convId = normalizeConvId(input.conversationId || input.session_id);
  captureDirtyBaseline(convId);

  let summary = `vault=${VAULT}`;
  try {
    const head = fs.readFileSync(INDEX_PATH, 'utf8').replace(/^\uFEFF/, '').slice(0, 800).replace(/\*\*/g, '');
    const m = head.match(/Cards:\s*\d+\s*\([^)\r\n]+\)/);
    if (m) summary = m[0].trim();
  } catch {}

  const msg = [
    `[Memory Vault active (${summary})]`,
    'Search before unfamiliar tasks: memory_search + verify applies_when / superseded_by and re-verify paths/numbers before citing.',
    'Write with memory_write (applies_when required; omit verified_at unless verified; mark deduced claims clearly); use memory_correct for outdated cards; never hand-edit INDEX.md routes.',
  ].join('\n');

  const out = isClaude
    ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: msg } }
    : { injectSteps: [{ systemMessage: { systemMessage: msg } }] };
  process.stdout.write(JSON.stringify(out));
}

main();
