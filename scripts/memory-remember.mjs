// Local, deterministic capture. Similarity is advisory and never rewrites another card.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { VAULT, isVaultCard, latestCorrection, parseCard, projectId, walk } from './memory-lib.mjs';
import { commitWrite, finishWrite, promoteDraft } from './memory-write.mjs';
import { topicsFor } from './memory-topics.mjs';
import { withVaultLock } from './vault-lock.mjs';

const folders = {
  project: '02-Projects', knowledge: '03-Knowledge', tool: '07-Tools',
  mistake: '08-Mistakes', env: '10-Env', relation: '20-Relation', note: '03-Knowledge',
};
export const REMEMBER_KINDS = Object.keys(folders);

function classify(text, project) {
  if (/报错|踩坑|乱码|故障|失败|\b(error|workaround|failed)\b/i.test(text)) return 'mistake';
  if (project || /项目|仓库|\b(repo|project)\b/i.test(text)) return 'project';
  if (/偏好|我喜欢|请始终|我希望|我习惯|\bI prefer\b/i.test(text)) return 'relation';
  if (/本机|操作系统|环境变量|\bmy machine\b/i.test(text)) return 'env';
  if (/命令行|工具|\b(cli|sdk|command)\b/i.test(text)) return 'tool';
  return 'knowledge';
}

const compact = text => text.replace(/\s+/g, ' ').trim();
const clean = text => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
const projectRule = /(?:本|当前|这个|该)(?:项目|仓库|工程)|\b(?:this|current) (?:project|repo(?:sitory)?)\b/i;

function plan(args) {
  const body = clean(args.text).replace(/^(?:(?:请|帮我)?记住[，,：:\s]*|remember(?: that)?[,\s:]+)/i, '').trim();
  if (!body || body.length > 16000 || /^---\s*$/m.test(body)) throw new Error('Expected plain text (1–16000 characters) without frontmatter');
  const project = projectId(args.project);
  const kind = args.kind ?? classify(body, project);
  if (!Object.hasOwn(folders, kind)) throw new Error('Unknown memory kind');
  if (!project && (kind === 'project' || projectRule.test(body))) {
    throw new Error('Provide project (e.g. --project owner/repo) to keep this rule scoped.');
  }
  if (args.tags && (!args.tags.length || args.tags.length > 8 || args.tags.some(t => !t.trim() || /[\r\n]/.test(t)))) {
    throw new Error('Expected 1–8 non-empty tags');
  }
  const title = compact(args.title || body.split(/\n|。|！|？/)[0] || body);
  const heading = Array.from(title).slice(0, 72).join('');
  const topics = topicsFor(body);
  const terms = body.match(/[a-zA-Z][a-zA-Z0-9_+.-]*/gu) || [];
  const autoTags = terms.map(t => t.toLowerCase().replace(/[.-]+$/, ''))
    .filter(t => t.length > 1 && t.length <= 40 && !/^(the|this|use|with|that|and|for|from|should|always|never|instead|project|repo)$/.test(t));
  const chinese = body.match(/部署|编译|构建|测试|依赖|安装|缓存|权限|超时|乱码|编码|脚本|配置|偏好|回滚|数据库|迁移|日志|备份|中文|回答|注释|文档|提交|分支/g) || [];
  const tags = [...new Set(args.tags ?? [...topics.flatMap(t => [t.key, t.label]), ...autoTags, ...chinese, kind])].slice(0, 8);
  if (args.applies_when !== undefined && !args.applies_when.trim()) throw new Error('Empty applies_when');
  const scope = args.applies_when?.trim() || (project ? 'Working in project ' + project : '');
  if (args.approve && !scope) throw new Error('Approval requires a concrete applies_when or project');
  const applies_when = scope || 'Reviewing the draft about ' + heading;
  const not_when = args.not_when?.trim() || '';
  const digest = createHash('sha256').update(JSON.stringify([project, applies_when, not_when, body])).digest('hex').slice(0, 16);
  const slug = Array.from(heading.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-')).slice(0, 34).join('').replace(/^-+|-+$/g, '');
  const rel = `${folders[kind]}/${slug || 'note'}-${digest}.md`;
  return { rel, body, title: heading, tags, kind, status: args.approve ? 'approved' : 'draft', applies_when, not_when, project: project || undefined };
}

// Dice similarity over identifiers and Han bigrams. Keep versions and negations.
// Case/spacing differences in code are suggestions, never silent deduplication.
function features(text) {
  const terms = new Set();
  for (const token of text.toLowerCase().match(/[a-z0-9][a-z0-9_.+-]*|\p{Script=Han}+/gu) || []) {
    if (/^[a-z0-9]/.test(token)) terms.add(token);
    else for (let i = 1; i < token.length; i++) terms.add(token.slice(i - 1, i + 1));
  }
  return terms;
}

function findMatches(card, draft) {
  const wanted = features(card.body);
  const topics = topicsFor(card.body);
  const candidates = [];
  let blocked = false;
  for (const file of walk(VAULT)) {
    const rel = path.relative(VAULT, file).split(path.sep).join('/');
    if (!isVaultCard(rel)) continue;
    const { fm, body } = parseCard(fs.readFileSync(file, 'utf8'));
    if ((fm?.project_id ?? '') !== (card.project ?? '')) continue;
    const original = clean(body);
    const correction = latestCorrection(original);
    const current = correction || original;
    const exact = current === card.body;
    const scopeMatches = fm?.applies_when === card.applies_when && (fm?.not_when || '') === card.not_when;
    if (exact && !correction && fm?.status === 'draft' && rel === draft?.rel &&
        fm.applies_when === draft.applies_when && (fm.not_when || '') === draft.not_when) {
      return { duplicate: { rel, status: 'draft', scopeUpdate: true } };
    }
    if (exact && scopeMatches && ['approved', 'draft', 'pending'].includes(fm?.status)) {
      return { duplicate: { rel, status: fm.status, corrected: !!correction } };
    }
    const other = features(current.slice(0, 16000));
    let overlap = 0;
    for (const term of wanted) if (other.has(term)) overlap++;
    const similarity = (2 * overlap) / Math.max(1, wanted.size + other.size);
    const sameTitle = compact(String(fm?.title || '')).toLowerCase() === card.title.toLowerCase();
    const samePath = rel === card.rel;
    const related = topics.length && (card.project || scopeMatches || card.kind === fm?.kind)
      && topicsFor(current.slice(0, 2000)).some(t => topics.some(other => other.key === t.key));
    const historical = !!correction && original.includes(card.body);
    if (samePath || historical) blocked = true;
    if (samePath || historical || exact || sameTitle || related || (overlap >= 2 && similarity >= 0.6) || similarity === 1) {
      candidates.push({ rel, title: fm?.title, status: fm?.status, applies_when: fm?.applies_when,
        not_when: fm?.not_when, current: current.slice(0, 300), similarity: +similarity.toFixed(2),
        reason: historical ? 'corrected' : samePath ? 'occupied' : exact ? 'same_text' : sameTitle ? 'same_title'
          : related ? 'same_topic' : 'similar_text' });
    }
  }
  return { blocked, candidates: candidates.sort((a, b) => b.similarity - a.similarity || a.rel.localeCompare(b.rel)).slice(0, 5) };
}

export async function remember(args) {
  const card = plan(args);
  const dry = !!args.dry_run;
  const draft = args.approve && args.applies_when && !card.project
    ? plan({ ...args, approve: false, applies_when: undefined }) : null;
  function apply() {
    const { duplicate, candidates, blocked } = findMatches(card, draft);
    const base = { ok: true, committed: false, dry_run: dry, card };
    if (duplicate) {
      base.card = { ...card, rel: duplicate.rel };
      if (args.approve && duplicate.status === 'draft' && (duplicate.rel === card.rel || duplicate.scopeUpdate) && !duplicate.corrected) {
        return { ...base, action: 'approved', result: promoteDraft(duplicate.rel, dry,
          duplicate.scopeUpdate ? card.applies_when : undefined) };
      }
      base.card.status = duplicate.status;
      return { ...base, action: 'duplicate', ...duplicate };
    }
    if (candidates.length && (!args.allow_similar || blocked)) {
      return { ...base, action: 'review', candidates };
    }
    return { ...base, action: 'created', result: commitWrite(card, dry) };
  }
  // No mkdir or lock file during a preview. Recheck everything under lock on commit.
  const { result, ...out } = dry ? apply() : withVaultLock(apply);
  if (!result) return out;
  if (dry && result.verifyPassed) return { ...out, action: 'preview', would: out.action, verify: result.verifyReport };
  const saved = await finishWrite(result, !dry);
  return { ...out, ...saved, action: saved.committed ? out.action : 'rejected' };
}
