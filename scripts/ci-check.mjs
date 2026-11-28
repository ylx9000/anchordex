#!/usr/bin/env node
// ci-check.mjs — Cross-platform repository verification (UTF-8 no-BOM, LF line endings, version parity, secret scan)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const plg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));

if (pkg.version !== plg.version) {
  console.error(`Version mismatch: package.json=${pkg.version} vs plugin.json=${plg.version}`);
  process.exit(1);
}

const files = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '.state') continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs);
    else files.push(abs);
  }
}
walk(REPO_ROOT);

const stalePlaceholderRe = new RegExp(['<your', '-username>'].join(''), 'i');
const staleRepoRe = new RegExp(['memory-vault', '-skill'].join(''), 'i');
const secretRe = /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{16,})\b/;
const absHomeRe = /[A-Za-z]:\\Users\\|\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\//;
const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const BINARY_EXT_RE = /\.(png|jpg|jpeg|webp|ico|pdf|zip|zst|zstd|pb)$/i;

const boms = [];
const crlfs = [];
const issues = [];

for (const abs of files.sort()) {
  const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, '/');
  const buf = fs.readFileSync(abs);
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    boms.push(rel);
  }
  if (BINARY_EXT_RE.test(abs) || buf.includes(0x00)) {
    continue;
  }
  if (/\.(md|mjs|js|json|yml|yaml|svg|toml|template)$/i.test(abs) && buf.includes(0x0D)) {
    crlfs.push(rel);
  }
  const text = buf.toString('utf8');
  text.split(/\r?\n/).forEach((line, idx) => {
    const secM = line.match(secretRe);
    if (secM) {
      issues.push(`${rel}:${idx + 1}: [redacted secret ${secM[0].slice(0, 4)}***]`);
    } else if (stalePlaceholderRe.test(line) || staleRepoRe.test(line) || absHomeRe.test(line) || emailRe.test(line)) {
      issues.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 120)}`);
    }
  });
}

if (boms.length || crlfs.length || issues.length) {
  if (boms.length) console.error('UTF-8 BOM detected:', boms);
  if (crlfs.length) console.error('CRLF line endings detected:', crlfs);
  if (issues.length) console.error('Disallowed pattern detected:', issues);
  process.exit(1);
}

console.log(`CI_CHECK_OK (files=${files.length}, version=${pkg.version}, boms=0, crlfs=0, issues=0)`);
