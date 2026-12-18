#!/usr/bin/env node
// hook-post-tool.mjs — Strips UTF-8 BOM from direct vault edits and records touched cards for Stop verification
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { STATE_DIR } from './hook-state.mjs';
import { VAULT, isVaultCard, normalizeConvId, safeResolveRel, writeFileAtomic } from './memory-lib.mjs';

const outEmpty = () => process.stdout.write('{}');

async function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}

  const args = input?.toolCall?.args || input?.tool_input || {};
  const target = String(args.Path || args.path || args.TargetFile || args.AbsolutePath || args.file_path || args.target_file || '').trim();
  if (!target) return outEmpty();

  const abs = path.resolve(target);
  if (!abs.toLowerCase().endsWith('.md')) return outEmpty();

  const rawRel = path.relative(VAULT, abs).replace(/\\/g, '/');
  let rel, safeAbs;
  try {
    ({ norm: rel, abs: safeAbs } = safeResolveRel(rawRel, VAULT));
  } catch {
    return outEmpty();
  }
  if (fs.existsSync(safeAbs)) {
    const buf = fs.readFileSync(safeAbs);
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
      writeFileAtomic(safeAbs, buf.subarray(3));
    }
  }

  if (isVaultCard(rel)) {
    const convId = normalizeConvId(input.conversationId || input.session_id);
    try {
      // One file per event prevents read/modify/write races between parallel tools.
      const event = path.join(STATE_DIR, 'pending', convId, randomUUID() + '.json');
      writeFileAtomic(event, JSON.stringify(rel));
    } catch {}
  }

  outEmpty();
}

main().catch(() => outEmpty());
