import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VAULT, isVaultCard, safeResolveRel } from './memory-lib.mjs';

export const STATE_DIR = process.env.MEMORY_VAULT_STATE_DIR ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.state');

export function dirtyCards() {
  const git = (...args) => execFileSync('git', ['-C', VAULT, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const prefix = git('rev-parse', '--show-prefix').trimEnd();
  // Porcelain uses repository-relative paths even from a nested vault.
  // Treat renames as a deletion plus an addition, including cross-boundary moves.
  const out = git('status', '--porcelain=v1', '-z', '--no-renames', '-uall', '--', '.');
  const files = Object.create(null);
  for (const entry of out.split('\0')) {
    const name = entry.slice(3);
    if (!name.startsWith(prefix)) continue;
    const rel = name.slice(prefix.length);
    if (!isVaultCard(rel)) continue;
    let abs;
    try { ({ abs } = safeResolveRel(rel)); } catch { continue; }
    files[rel] = fs.statSync(abs, { throwIfNoEntry: false })?.mtimeMs ?? null;
  }
  return files;
}
