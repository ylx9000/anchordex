#!/usr/bin/env node
// hook-pre-invocation.mjs — Dynamically recalls Top 0~3 high-precision memory cards per user prompt
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STATE_DIR } from './hook-state.mjs';
import { searchVaultCards } from './memory-search.mjs';
import { VAULT, normalizeConvId, writeFileAtomic } from './memory-lib.mjs';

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

  const transcriptPath = String(input.transcriptPath || input.transcript_path || '');
  if (/[\\/]subagents[\\/]/i.test(transcriptPath)) return outEmpty();

  const isClaude = process.argv.includes('--claude') ||
    (!input.conversationId && !input.hookEventName && input.lastUserInput === undefined &&
      Boolean(input.session_id || input.hook_event_name || input.prompt !== undefined));
  const rawPrompt = input.lastUserInput !== undefined ? input.lastUserInput : input.prompt;
  const prompt = extractUserPrompt(rawPrompt);
  if (
    prompt.length < 6 ||
    /^(ok|yes|no|continue|go ahead|sounds good|thanks|好|好的|行|可以|是|嗯|谢谢|继续)[!！。.\s]*$/i.test(prompt)
  ) {
    return outEmpty();
  }

  const convId = normalizeConvId(input.conversationId || input.session_id);
  const preFile = path.join(STATE_DIR, `pre-${convId}.json`);
  let version = 0;
  try { version = fs.statSync(path.join(VAULT, '00-System', 'INDEX.md')).mtimeMs; } catch {}
  const hash = crypto.createHash('sha1').update(JSON.stringify([VAULT, version, process.env.MEMORY_VAULT_PROJECT, prompt])).digest('hex').slice(0, 16);
  try {
    const prev = JSON.parse(fs.readFileSync(preFile, 'utf8'));
    if (prev && prev.hash === hash && Date.now() - prev.at < 60000) return outEmpty();
  } catch {}
  const res = searchVaultCards({ query: prompt, limit: 30 });
  const strong = (res.results || []).filter((r) => r.autoRecall === true).slice(0, 3);
  if (!strong.length) return outEmpty();

  try { writeFileAtomic(preFile, JSON.stringify({ hash, at: Date.now() })); } catch {}
  const lines = ['[Memory Vault auto-recall — verify applies_when and local anchors before citing]'];
  for (const r of strong) {
    const star = '★'.repeat(r.tier || 3);
    const aw = r.applies_when ? ` (applies_when: ${r.applies_when.slice(0, 70)})` : '';
    const title = r.corrected ? 'Latest correction: ' + r.snippet.slice(0, 120) : r.title.slice(0, 60);
    lines.push(`- ${star} [${r.status}, ${r.verified_at || 'unverified'}] \`${r.rel}\`: ${title}${aw}`);
  }

  const out = isClaude
    ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: lines.join('\n') } }
    : { injectSteps: [{ systemMessage: { systemMessage: lines.join('\n') } }], terminationBehavior: '' };
  process.stdout.write(JSON.stringify(out));
}

main().catch(() => outEmpty());
