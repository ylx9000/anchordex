import fs from 'node:fs';
import { auditCard, isVaultCard, latestCorrection, parseCard, projectId, safeResolveRel } from './memory-lib.mjs';
import { searchMemory } from './memory-search.mjs';

const SECTION = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const ANSWER = /^(?:fix|resolution|solution|workaround|conclusion|answer|recommendation|steps|解决方案|解决方法|修复(?:方法)?|做法|结论|建议|处理方法|步骤)(?:$|[ :：-])/i;

function extract(body, level) {
  const corrected = latestCorrection(body);
  // Do not mix a superseded claim back into a short answer.
  if (corrected) return { text: corrected, source: 'correction' };
  const sections = [{ heading: '', lines: [] }];
  let fence = '';
  for (const line of body.split(/\r?\n/)) {
    const marker = line.trim().match(/^(`{3,}|~{3,})/)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
    }
    const heading = !fence && line.match(SECTION);
    if (heading) sections.push({ heading: heading[1], lines: [] });
    else sections.at(-1).lines.push(line);
  }
  const usable = sections.filter(s => s.lines.some(line => line.trim()));
  const best = usable.find(s => ANSWER.test(s.heading)) || usable[0];
  const text = best?.lines.join('\n').trim() || body.trim();
  if (level === 1) return { text: text.split(/\n\s*\n/)[0], source: best?.heading || 'body' };
  const details = usable.filter(s => s !== best).map(s => [s.heading, s.lines.join('\n').trim()].filter(Boolean).join('\n'));
  return { text: [text, ...details].join('\n\n'), source: best?.heading || 'body' };
}

function bounded(text, max) {
  if (max === undefined || text.length <= max) return { content: text, truncated: false };
  // Count Unicode code points without splitting a surrogate pair.
  let end = 0;
  for (const char of text) {
    if (max-- === 0) break;
    end += char.length;
  }
  return { content: text.slice(0, end), truncated: end < text.length };
}

export function handleRead(args) {
  const { rel, query, level = query ? 1 : 3, max_chars: max } = args;
  if ((rel != null) === (query != null) || (query != null && !query.trim())) throw new Error('Provide either rel or query');
  if (!Number.isInteger(level) || level < 0 || level > 3) throw new Error('Expected level 0–3');
  if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 1000000)) throw new Error('Expected max_chars 1–1000000');
  let selected = rel;
  if (query) {
    const { results } = searchMemory({ query, project: args.project, limit: 30 });
    const eligible = results.filter(r => r.autoRecall);
    const choices = results.filter(r => r.decision !== 'excluded' && (r.strongHits || r.weakHits || r.topicMatch));
    if (eligible.length !== 1 || eligible[0] !== choices[0]) {
      return { action: choices.length ? 'choose' : 'no_match', query,
        candidates: choices.slice(0, 5).map(({ rel, title, status, project, applies_when, not_when, reason }) =>
          ({ rel, title, status, project, applies_when, not_when, reason })) };
    }
    selected = eligible[0].rel;
  }
  const { norm, abs } = safeResolveRel(selected);
  if (!fs.existsSync(abs)) throw new Error('Card not found: ' + norm);
  const raw = fs.readFileSync(abs, 'utf8');
  const content = raw.replace(/^\uFEFF/, '');
  const parsed = parseCard(content);
  const project = parsed.fm?.project_id;
  if (project != null && (!project || project !== projectId(args.project))) {
    throw new Error('Card requires matching project ID');
  }
  const meta = isVaultCard(norm) ? auditCard(norm, content, fs.statSync(abs).mtimeMs, { parsed }) : null;
  if (query && meta?.status !== 'approved') throw new Error('Card changed. Retry search.');
  const notice = meta?.status === 'superseded'
    ? `This card is superseded. Read replacement instead: ${meta.supersededBy || '(unspecified)'}`
    : meta?.status === 'reverted' ? 'This card is reverted.'
      : meta && meta.status !== 'approved' ? `Status: ${meta.status}. Review before using.`
        : meta && meta.tier < 3 ? `Credibility ★${meta.tier} (${meta.flags.filter(f => f.sev !== 'info').map(f => f.code).join('+') || 'needs review'}). Re-verify anchors before citing.`
          : undefined;
  const info = meta ? {
    title: meta.title, status: meta.status, tier: meta.tier, project,
    superseded_by: meta.supersededBy || undefined,
    ...(level > 0 && { applies_when: meta.appliesWhen || undefined, not_when: meta.notWhen || undefined,
      verified_at: meta.verifiedAt || undefined }),
    ...(level >= 2 && { tags: meta.tags, evidence: meta.evidence || undefined,
      superseded_at: meta.supersededAt || undefined, flags: meta.flags }),
  } : undefined;
  const base = { rel: norm, level, meta: info, notice };
  if (level === 0 || (level < 3 && meta?.isRetired)) return base;
  if (level === 3) return { ...base, abs, hasBom: raw.charCodeAt(0) === 0xFEFF,
    bytes: Buffer.byteLength(content, 'utf8'), ...bounded(content, max) };
  const { text, source } = extract(parsed.body, level);
  return { ...base, source, ...bounded(text, max ?? (level === 1 ? 360 : 1200)) };
}
