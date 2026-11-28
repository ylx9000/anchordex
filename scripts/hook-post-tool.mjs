#!/usr/bin/env node
// hook-post-tool.mjs — Strips UTF-8 BOM from direct vault edits and records touched cards for Stop verification
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VAULT, isVaultCard, normalizeConvId } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.join(PLUGIN_ROOT, '.state');

const outEmpty = () => process.stdout.write('{}');

async function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}

  const args = input?.toolCall?.args || {};
  const target = String(args.Path || args.path || args.TargetFile || args.AbsolutePath || args.file_path || args.target_file || '').trim();
  if (!target) return outEmpty();

  const abs = path.resolve(target);
  const cmpAbs = process.platform === 'win32' ? abs.toLowerCase() : abs;
  const cmpVault = process.platform === 'win32' ? VAULT.toLowerCase() : VAULT;
  if (!cmpAbs.startsWith(cmpVault + path.sep) || !cmpAbs.endsWith('.md')) return outEmpty();

  const rel = path.relative(VAULT, abs).replace(/\\/g, '/');
  if (fs.existsSync(abs)) {
    const buf = fs.readFileSync(abs);
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
      fs.writeFileSync(abs, buf.subarray(3));
    }
  }

  if (isVaultCard(rel)) {
    const convId = normalizeConvId(input.conversationId);
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const stateFile = path.join(STATE_DIR, `${convId}.json`);
      let touched = [];
      try { touched = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
      if (!Array.isArray(touched)) touched = [];
      if (!touched.includes(rel)) touched.push(rel);
      fs.writeFileSync(stateFile, JSON.stringify(touched), 'utf8');
    } catch {}
  }

  outEmpty();
}

main().catch(() => outEmpty());
