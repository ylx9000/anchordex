#!/usr/bin/env node
// hook-post-tool.mjs — Strips UTF-8 BOM from direct vault edits and records touched cards for Stop verification
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VAULT, isVaultCard, normalizeConvId, safeResolveRel, writeFileAtomic } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.join(PLUGIN_ROOT, '.state');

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
      const stateFile = path.join(STATE_DIR, `${convId}.json`);
      let touched = [];
      try { touched = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
      if (!Array.isArray(touched)) touched = [];
      if (!touched.includes(rel)) touched.push(rel);
      writeFileAtomic(stateFile, JSON.stringify(touched));
    } catch {}
  }

  outEmpty();
}

main().catch(() => outEmpty());
