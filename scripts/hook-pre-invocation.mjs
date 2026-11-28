#!/usr/bin/env node
// hook-pre-invocation.mjs — Dynamically recalls Top 0~3 high-precision memory cards per user prompt
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { searchVaultCards } from './memory-search.mjs';
import { normalizeConvId } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.join(PLUGIN_ROOT, '.state');

const outEmpty = () => process.stdout.write('{}');

function extractUserPrompt(raw) {
  let s = String(raw || '').trim();
  const reqMatches = [...s.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)];
  if (reqMatches.length) s = reqMatches.map((m) => m[1].trim()).join(' ');
  return s.replace(/\s+/g, ' ').trim();
}

async function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}

  if (/[\\/]subagents[\\/]/i.test(String(input.transcriptPath || ''))) return outEmpty();

  const prompt = extractUserPrompt(input.lastUserInput);
  if (
    prompt.length < 6 ||
    /^(ok|yes|no|continue|go ahead|sounds good|thanks|好|好的|行|可以|是|嗯|谢谢|继续)[!！。.\s]*$/i.test(prompt)
  ) {
    return outEmpty();
  }

  const convId = normalizeConvId(input.conversationId);
  const preFile = path.join(STATE_DIR, `pre-${convId}.json`);
  const hash = crypto.createHash('sha1').update(prompt).digest('hex').slice(0, 16);
  try {
    const prev = JSON.parse(fs.readFileSync(preFile, 'utf8'));
    if (prev && prev.hash === hash) return outEmpty();
  } catch {}
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(preFile, JSON.stringify({ hash, at: Date.now() }), 'utf8');
  } catch {}

  const res = searchVaultCards({ query: prompt, limit: 3 });
  const strong = (res.results || []).filter((r) => r.autoRecall === true).slice(0, 3);
  if (!strong.length) return outEmpty();

  const lines = ['[Memory Vault auto-recall — verify applies_when and local anchors before citing]'];
  for (const r of strong) {
    const star = '★'.repeat(r.tier || 3);
    const aw = r.applies_when ? ` (applies_when: ${r.applies_when.slice(0, 70)})` : '';
    lines.push(`- ${star} \`${r.rel}\`: ${r.title.slice(0, 60)}${aw}`);
  }

  process.stdout.write(JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: lines.join('\n') } }],
    terminationBehavior: '',
  }));
}

main().catch(() => outEmpty());
