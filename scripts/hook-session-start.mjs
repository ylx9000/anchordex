#!/usr/bin/env node
// hook-session-start.mjs — Injects Memory Vault baseline and records initial git dirty baseline
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR, dirtyCards } from './hook-state.mjs';
import { VAULT, normalizeConvId, writeFileAtomic } from './memory-lib.mjs';

const INDEX_PATH = path.join(VAULT, '00-System', 'INDEX.md');

function pruneStaleState() {
  try {
    const cutoff = Date.now() - 7 * 86400000;
    for (const f of fs.readdirSync(STATE_DIR)) {
      if (!/^(pre|base)-.*\.json$/.test(f)) continue;
      const p = path.join(STATE_DIR, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch {}
    }
  } catch {}
}

function captureDirtyBaseline(convId) {
  if (!convId) return;
  try {
    const files = dirtyCards();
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
    'Capture a draft with memory_remember or write with memory_write (applies_when required; omit verified_at unless verified; mark deduced claims clearly); use memory_correct for outdated cards; never hand-edit INDEX.md routes.',
  ].join('\n');

  const out = isClaude
    ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: msg } }
    : { injectSteps: [{ systemMessage: { systemMessage: msg } }] };
  process.stdout.write(JSON.stringify(out));
}

main();
