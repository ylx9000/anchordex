#!/usr/bin/env node
// memory-search.mjs — Portable hybrid EN/CJK field-weighted IDF search engine with single-file cache and high-precision autoRecall gate
import { requestedTopic } from './memory-topics.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {
  VAULT,
  projectId,
  CACHE_FILE,
  auditCard,
  parseCard,
  latestCorrection,
  searchCard,
  walk,
  localDay,
  isSystemArtifact,
  isMainModule,
  isVaultCard,
  parseIntParam,
  NOISE_RE,
  DAILY_RE,
} from './memory-lib.mjs';

const INDEX_PATH = path.join(VAULT, '00-System', 'INDEX.md');
const SYNONYMS_JSON = path.join(VAULT, '00-System', 'synonyms.json');

const BASE_STRICT_SYNONYMS = [
  ['memory-vault', 'memory_vault', '记忆库', '记忆卡'],
  ['memory-verify', 'memory_verify'],
  ['memory-harvest', 'memory_harvest'],
  ['memory-correct', 'memory_correct'],
  ['memory-write', 'memory_write'],
  ['memory-search', 'memory_search'],
  ['utf8', 'utf-8'],
];

const BASE_WEAK_ASSOCIATIONS = {
  powershell: ['ps1', 'encoding', 'bom', '编码', '乱码'],
  ps1: ['powershell', 'bom', 'encoding', '编码', '乱码'],
  encoding: ['bom', 'utf8', 'utf-8', 'gbk', '乱码'],
  '编码': ['bom', 'utf8', 'utf-8', '乱码', 'gbk'],
  '乱码': ['bom', 'utf8', 'utf-8', '编码', 'gbk', 'mojibake'],
  '脚本': ['script', 'scripts', 'ps1'],
  '中文': ['non-ascii', 'chinese'],
  '卡住': ['timeout', 'locked', 'busy'],
  '锁库': ['sqlite_busy', 'locked', 'wal'],
  '超时': ['timeout'],
  '依赖': ['dependencies', 'npm', 'pnpm', 'yarn'],
  '装包': ['install', 'npm', 'pnpm', 'yarn'],
  '包管理器': ['npm', 'pnpm', 'yarn', 'package manager'],
  '校验': ['verify', 'selftest', 'memory-verify'],
  verify: ['校验', 'selftest', 'memory-verify'],
  harvest: ['memory-harvest', '收割'],
};

const QUERY_STOP = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '和', '与', '或', '在', '是', '有', '被', '把', '让', '给',
  '用', '为', '一个', '这个', '那个', '怎么', '如何', '为什么', '什么', '一下', '帮我', '请你', '可以', '关于',
  '请问', '看看', '检查', '现在', '已经', '还有', '还是', '不是', '没有', '问题', '情况', '一切',
  '之前', '上次', '当时', '以前', '记得', '后来', '最后', '记不清', '来着', '帮忙', '搞定', '解决了',
  '详细', '复查', '排查', '处理', '解决', '办法', '原因', '这里', '这段', '修改', '写个', '写一', '怎么写', '怎么调',
  '比较', '适合', '区别', '之间', '怎样', '哪些', '哪个', '需要', '想要',
  'the', 'is', 'are', 'to', 'of', 'and', 'in', 'for', 'on', 'with', 'how', 'why', 'what', 'can', 'you', 'this', 'that',
  'a', 'an', 'it', 'do', 'does', 'did', 'my', 'your', 'please', 'help', 'explain', 'write', 'create', 'fix', 'check',
]);

const BASE_GENERIC_TERMS = [
  'powershell', 'ps1', 'python', 'css', 'html', 'js', 'ts', 'javascript', 'typescript',
  'json', 'yaml', 'yml', 'toml', 'git', 'node', 'npm', 'pnpm', 'react', 'vue', 'nginx',
  'sql', 'tcp', 'http', 'https', 'api', 'ui', 'ux', 'utf8', 'utf-8', 'bom', 'csv',
  'encoding', 'config', 'verify', 'deploy', 'summary', 'thought', 'thinking', 'plugin', 'docker',
  '编码', '乱码', '配置', '校验', '验证', '检测', '代理', '翻译', '插件', '部署',
  '中文', '脚本', '环境变量', '工作区', '权限', '弹窗', '浏览器', '超时', '重构', '字体', '界面',
  '没效果', '不生效', '没生效',
];

const CORE_CJK_VOCAB = new Set([
  '脚本', '中文', '卡住', '锁库', '依赖', '装包', '包管理器',
  '插件', '生效', '不生效', '没生效', '没效果', '部署', '覆盖',
  '记忆库', '记忆卡', '索引', '自证', '校验', '审计', '更正', '纠错', '替代', '归档', '收割', '假绿',
  '编码', '乱码', '环境变量', '工作区', '权限', '弹窗', '浏览器', '超时', '重构', '配置',
]);

// CJK Unified Ideographs + Extension A + Hiragana/Katakana + Hangul Syllables
const CJK_CHAR_CLASS = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3040-\\u309f\\u30a0-\\u30ff\\uac00-\\ud7af';
const CJK_ONLY_RE = new RegExp(`^[${CJK_CHAR_CLASS}]+$`);
const CJK_SEQ_RE = new RegExp(`[${CJK_CHAR_CLASS}]+`, 'g');
const CJK_3PLUS_RE = new RegExp(`[${CJK_CHAR_CLASS}]{3,}`);
const CJK_VOCAB_RE = new RegExp(`^[${CJK_CHAR_CLASS}]{2,8}$`);
export const CJK_TAG_RE = new RegExp(`^[${CJK_CHAR_CLASS}]{2,6}$`);
const MIXED_PART_RE = new RegExp(`[a-z0-9._:-]+|[${CJK_CHAR_CLASS}]+`, 'g');
const NW_PHRASE_RE = new RegExp(`[a-z0-9._-]+\\s+[a-z0-9._-]+|[${CJK_CHAR_CLASS}]{3,8}`, 'g');

function loadSynonyms(addStrictGroup, addWeak, genericSet) {
  try {
    const raw = fs.readFileSync(SYNONYMS_JSON, 'utf8').replace(/^\uFEFF/, '');
    const custom = JSON.parse(raw);
    if (Array.isArray(custom?.strict)) {
      for (const g of custom.strict) if (Array.isArray(g)) addStrictGroup(g);
    }
    if (custom?.weak && typeof custom.weak === 'object') {
      for (const [k, list] of Object.entries(custom.weak)) if (Array.isArray(list)) addWeak(k, list);
    }
    if (Array.isArray(custom?.generic)) {
      for (const g of custom.generic) genericSet.add(String(g).trim().toLowerCase());
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      process.stderr.write(`[memory-search] Warning: failed to load ${SYNONYMS_JSON}: ${err?.message || err}\n`);
    }
  }
}

export function loadTaxonomy() {
  const strictMap = new Map();
  const addStrictGroup = (group) => {
    const low = group.map((g) => String(g).trim().toLowerCase()).filter(Boolean);
    for (const w of low) {
      const others = low.filter((o) => o !== w);
      const prev = strictMap.get(w) || [];
      for (const o of others) if (!prev.includes(o)) prev.push(o);
      strictMap.set(w, prev);
    }
  };
  for (const g of BASE_STRICT_SYNONYMS) addStrictGroup(g);

  const weakMap = new Map();
  const addWeak = (k, list) => {
    const kl = String(k).trim().toLowerCase();
    const prev = weakMap.get(kl) || [];
    for (const item of list) {
      const il = String(item).trim().toLowerCase();
      if (il && il !== kl && !prev.includes(il)) prev.push(il);
    }
    weakMap.set(kl, prev);
  };
  for (const [k, list] of Object.entries(BASE_WEAK_ASSOCIATIONS)) addWeak(k, list);

  const genericSet = new Set(BASE_GENERIC_TERMS);
  const cjkVocab = new Set(CORE_CJK_VOCAB);

  loadSynonyms(addStrictGroup, addWeak, genericSet);

  for (const k of strictMap.keys()) {
    if (CJK_VOCAB_RE.test(k) && !QUERY_STOP.has(k)) cjkVocab.add(k);
  }
  return { strictMap, weakMap, genericSet, cjkVocab };
}

export function buildTagVocab(tagFreq, activeCount) {
  const tagVocab = new Set();
  for (const [tl, cnt] of Object.entries(tagFreq || {})) {
    if (!CJK_TAG_RE.test(tl) || QUERY_STOP.has(tl)) continue;
    const minCnt = tl.length >= 3 ? 1 : 2;
    if (cnt >= minCnt && cnt <= Math.max(8, Math.floor(activeCount * 0.25))) tagVocab.add(tl);
  }
  return tagVocab;
}

function extractCjkTerms(seg, vocab) {
  const found = [];
  const leftovers = [];
  let gap = '';
  const flushGap = () => {
    if (gap.length >= 2 && !QUERY_STOP.has(gap) && !leftovers.includes(gap)) leftovers.push(gap);
    gap = '';
  };
  let i = 0;
  while (i < seg.length) {
    let matchedVocab = '';
    let matchedStop = '';
    const maxLen = Math.min(8, seg.length - i);
    for (let len = maxLen; len >= 2; len--) {
      const cand = seg.slice(i, i + len);
      if (vocab.has(cand) && !QUERY_STOP.has(cand)) { matchedVocab = cand; break; }
      if (!matchedStop && QUERY_STOP.has(cand)) matchedStop = cand;
    }
    if (matchedVocab) {
      flushGap();
      if (!found.includes(matchedVocab)) found.push(matchedVocab);
      i += matchedVocab.length;
    } else if (matchedStop) {
      flushGap();
      i += matchedStop.length;
    } else {
      const ch = seg[i];
      if (QUERY_STOP.has(ch) && gap.length === 0) i++;
      else { gap += ch; i++; }
    }
  }
  flushGap();
  return { found, leftovers };
}

export function expandSearchTerms(query, extraVocab = null, taxonomy = null) {
  const tax = taxonomy || loadTaxonomy();
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return { words: [], synonyms: [], weakTerms: [], bigrams: [] };

  const vocab = extraVocab ? new Set([...tax.cjkVocab, ...extraVocab]) : tax.cjkVocab;
  const rawParts = raw.split(/[\s,，。；;？！?!|/\\()（）\[\]"'“”‘’]+/).filter(Boolean);
  const words = [];
  const bigramSources = [];

  const pushWord = (w) => {
    if (!w || QUERY_STOP.has(w)) return;
    if (/^\d+$/.test(w) && w.length < 2) return;
    if (w.length >= 2 && !words.includes(w)) words.push(w);
  };

  const handleSegment = (seg) => {
    if (!seg || QUERY_STOP.has(seg)) return;
    if (CJK_ONLY_RE.test(seg) && seg.length >= 4) {
      const { found, leftovers } = extractCjkTerms(seg, vocab);
      if (found.length > 0 || (leftovers.length && leftovers[0] !== seg)) {
        for (const e of found) pushWord(e);
        for (const l of leftovers) pushWord(l);
        if (seg.length <= 5 && !found.includes(seg) && leftovers.length === 0) pushWord(seg);
        if (!bigramSources.includes(seg)) bigramSources.push(seg);
        return;
      }
    }
    pushWord(seg);
    if (CJK_3PLUS_RE.test(seg) && !bigramSources.includes(seg)) bigramSources.push(seg);
  };

  for (const part of rawParts) {
    const mixed = part.match(MIXED_PART_RE);
    if (mixed && mixed.length > 1) {
      for (const seg of mixed) handleSegment(seg);
    } else {
      handleSegment(part.replace(/[.:]+$/, ''));
    }
  }

  const bigrams = [];
  for (const src of bigramSources) {
    const cjk = src.match(CJK_SEQ_RE) || [];
    for (const seg of cjk) {
      for (let i = 0; i <= seg.length - 2; i++) {
        const bg = seg.slice(i, i + 2);
        if (!QUERY_STOP.has(bg) && !words.includes(bg) && !bigrams.includes(bg)) bigrams.push(bg);
      }
    }
  }

  const synonyms = [];
  const weakTerms = [];
  for (const w of words) {
    for (const s of (tax.strictMap.get(w) || [])) {
      if (!words.includes(s) && !synonyms.includes(s)) synonyms.push(s);
    }
    for (const wt of (tax.weakMap.get(w) || [])) {
      if (!words.includes(wt) && !synonyms.includes(wt) && !weakTerms.includes(wt)) weakTerms.push(wt);
    }
  }
  return { words, synonyms, weakTerms, bigrams };
}

function buildSnippet({body, snippetBase}, terms) {
  for (const line of String(body || '').split('\n')) {
    const t = line.trim();
    if (!t || t === '---') continue;
    const lower = t.toLowerCase();
    if (terms.some((term) => lower.includes(term))) return t.slice(0, 180);
  }
  return String(snippetBase || '').slice(0, 180);
}

// Long-lived MCP processes can reuse one parsed snapshot. Always compare the entire
// on-disk payload AND recheck the index, synonyms and each card on every request.
let lastSnapshot;
const prepared = new WeakMap();
const MAX_RETAINED_CHARS = 8 * 1024 * 1024;

function tryLoadCache() {
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8').replace(/^\uFEFF/, '');
    const cache = lastSnapshot?.raw === raw ? lastSnapshot.cache : JSON.parse(raw);
    if (!cache || cache.schemaVersion !== 3 || cache.generatedAt?.slice(0, 10) !== localDay(new Date(Date.now())) || !Array.isArray(cache.cards) || !cache.tagFreq || typeof cache.tagFreq !== 'object') return null;
    if (path.resolve(cache.vault || '') !== path.resolve(VAULT)) return null;

    const idxSt = fs.statSync(INDEX_PATH);
    if (idxSt.mtimeMs !== cache.indexMtimeMs || idxSt.size !== Number(cache.indexSize || 0)) {
      return null;
    }
    let synMtimeMs = 0;
    try { synMtimeMs = fs.statSync(SYNONYMS_JSON).mtimeMs; } catch {}
    if (synMtimeMs !== cache.synonymsMtimeMs) return null;
    // Match metadata only against paths discovered by a symlink-skipping walk.
    // Never resolve a filesystem path supplied by the cache.
    const byRel = new Map(cache.cards.map(c => [c.rel, c]));
    if (byRel.size !== cache.cards.length) return null;
    for (const fp of walk(VAULT)) {
      const rel = path.relative(VAULT, fp).replace(/\\/g, '/');
      if (!isVaultCard(rel)) continue;
      const card = byRel.get(rel);
      if (!card || typeof card.body !== 'string' || !Array.isArray(card.tags)) return null;
      const st = fs.lstatSync(fp);
      if (!st.isFile() || st.mtimeMs !== card.mtimeMs || st.ctimeMs !== card.ctimeMs || st.size !== card.size) return null;
      byRel.delete(rel);
    }
    if (byRel.size) return null;
    const safeTagFreq = Object.create(null);
    for (const [k, v] of Object.entries(cache.tagFreq)) {
      if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') safeTagFreq[k] = v;
      else if (k === 'constructor') safeTagFreq[k] = v;
    }
    lastSnapshot = raw.length <= MAX_RETAINED_CHARS ? { raw, cache } : undefined;
    return { cards: cache.cards, tagFreq: safeTagFreq, fromCache: true };
  } catch {
    return null;
  }
}

function scanVaultOnceForSearch(tax) {
  const files = walk(VAULT, []);
  const cards = [];
  const tagFreq = Object.create(null);
  for (const f of files) {
    const base = path.basename(f);
    const rel = path.relative(VAULT, f).replace(/\\/g, '/');
    if (isSystemArtifact(rel)) continue;
    if (NOISE_RE.test(base) || DAILY_RE.test(base)) continue;
    let raw = '';
    try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const st = fs.statSync(f);
    const parsed = parseCard(raw);
    const au = auditCard(rel, raw, st.mtimeMs, { vault: VAULT, parsed });
    if (!au.isRetired) {
      for (const t of au.tags) {
        const tl = String(t).trim().toLowerCase();
        if (tl !== '__proto__' && (CJK_TAG_RE.test(tl) || /^[a-z0-9._-]{2,24}$/.test(tl))) {
          tagFreq[tl] = (tagFreq[tl] || 0) + 1;
        }
      }
    }
    cards.push(searchCard(rel, st, parsed, au));
  }
  const activeCount = cards.filter((c) => !c.isRetired).length || 1;
  const tagVocab = buildTagVocab(tagFreq, activeCount);
  for (const c of cards) {
    const nwLow = String(c.notWhen || '').trim().toLowerCase();
    if (nwLow) {
      const parsedNw = expandSearchTerms(nwLow, tagVocab, tax);
      c.notWhenParsed = { words: parsedNw.words, bigrams: parsedNw.bigrams };
    }
  }
  return { cards, tagFreq, fromCache: false };
}

// Named version pairs prevent a number belonging to another product from satisfying scope.
const PRODUCT_VERSION = /\b(powershell|pwsh|node(?:\.js)?|python|windows|ubuntu|react|vue|postgres(?:ql)?|java|mysql)[ \t]*v?(\d+(?:\.\d+){0,2})(\+)?(?![\d]|\.\d)/gi;
function versions(text) {
  return Array.from(text.matchAll(PRODUCT_VERSION), ([, product, value, plus]) => ({
    product: product.toLowerCase().replace(/^pwsh$/, 'powershell').replace(/^node\.js$/, 'node').replace(/^postgresql$/, 'postgres'),
    value, plus,
  }));
}
function versionDecision(card, provided, query, symptomTerms, textHasTerm) {
  if (!/\d/.test(card.appliesWhen || '') && !/\d/.test(card.notWhen || '')) return '';
  const required = versions(card.appliesWhen || '');
  if (/\bpure ascii\b/i.test(card.notWhen) && /(?:^|[^a-z-])ascii\b/i.test(query) && !/non[- ]?ascii/i.test(query)) return 'not_when';
  const compatible = (rule, v) => {
    if (rule.plus) return v.value.localeCompare(rule.value, 'en', { numeric: true }) >= 0;
    return v.value === rule.value || v.value.startsWith(rule.value + '.');
  };
  if (versions(card.notWhen || '').some(rule =>
    provided.some(v => v.product === rule.product && compatible(rule, v)))) return 'not_when';
  for (const rule of required) {
    const given = provided.filter(v => v.product === rule.product);
    if (!given.length) return 'version_needed';
    const allowed = required.filter(r => r.product === rule.product);
    if (given.some(v => !allowed.some(r => compatible(r, v)))) {
      if (given.every(v => allowed.some(r => r.value.startsWith(v.value + '.')))) return 'version_needed';
      return 'version_mismatch';
    }
  }
  // Matching only the host and its version does not identify a particular failure.
  if (required.length && card.kind === 'mistake') {
    const topic = [card.title, card.appliesWhen, ...card.tags].join(' ').toLowerCase();
    if (!symptomTerms.some(w => textHasTerm(topic, w))) return 'symptom_needed';
  }
  return '';
}

export function searchVaultCards({ project, query = '', kind = '', tag = '', includeRetired = false, limit = 8 } = {}) {
  const scope = projectId(project);
  const qStr = String(query || '').trim();
  const suppliedVersions = versions(qStr);
  const topic = scope && requestedTopic(qStr);
  const kindFilter = String(kind || '').trim().toLowerCase();
  const tagFilter = String(tag || '').trim().toLowerCase();
  const maxLimit = Math.max(1, Math.min(parseIntParam(limit, 8, { min: 1 }), 30));

  const tax = loadTaxonomy();
  const cached = tryLoadCache();
  if (!cached) lastSnapshot = undefined;
  const snapshot = cached || scanVaultOnceForSearch(tax);
  const { fromCache } = snapshot;
  const cards = snapshot.cards.filter(c => !c.project || c.project === scope);
  let tagFreq = snapshot.tagFreq;
  if (cards.length !== snapshot.cards.length) {
    tagFreq = Object.create(null);
    for (const c of cards) if (!c.isRetired) for (const tag of c.tags) {
      const key = String(tag).trim().toLowerCase();
      tagFreq[key] = (tagFreq[key] || 0) + 1;
    }
  }
  const activeCount = cards.filter((c) => !c.isRetired).length || 1;

  const tagVocab = buildTagVocab(tagFreq, activeCount);

  const { words, synonyms, weakTerms, bigrams } = expandSearchTerms(qStr, tagVocab, tax);

  if (qStr && !words.length && !bigrams.length && !topic) return { query: qStr, fromCache, totalMatches: 0, results: [] };
  let symptomTerms = [];
  if (suppliedVersions.length) {
    const remainder = qStr.replace(PRODUCT_VERSION, ' ').replace(/\.?\bps1\b/gi, ' ');
    const hints = expandSearchTerms(remainder, tagVocab, tax);
    symptomTerms = [...hints.words, ...hints.synonyms, ...hints.weakTerms].filter(w =>
      !/^(?:script|scripts|脚本|中文|non-ascii|chinese|windows|powershell|pwsh|ps1|\.ps1)$/.test(w));
  }
  const loaded = [];
  const df = new Map();
  const allTerms = [...words, ...synonyms, ...weakTerms];
  const termPatternCache = new Map();
  const textHasTerm = (text, term) => {
    if (!text) return false;
    if ((term.length <= 3 || /\d/.test(term)) && /^[a-z0-9_-]+$/i.test(term)) {
      let re = termPatternCache.get(term);
      if (!re) {
        re = new RegExp(`(?:^|[^a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`);
        termPatternCache.set(term, re);
      }
      return re.test(text);
    }
    return text.includes(term);
  };

  for (const c of cards) {
    if (!includeRetired && c.isRetired) continue;
    const fmKind = String(c.kind || '').toLowerCase();
    if (kindFilter && fmKind !== kindFilter) continue;
    if (tagFilter && !c.tags.some(t => String(t).toLowerCase().includes(tagFilter))) continue;
    let item = fromCache && prepared.get(c);
    if (!item) {
      const titleLow = String(c.title || '').toLowerCase();
      const relLow = String(c.rel || '').toLowerCase();
      const awLow = String(c.appliesWhen || '').toLowerCase();
      const tagsJoined = (c.tags || []).join(' ').toLowerCase();
      const bodyLow = c.body.toLowerCase();
      const blob = [titleLow, tagsJoined, awLow, relLow, bodyLow].join('\n');
      item = { c, fmKind, titleLow, relLow, awLow, tagsJoined, bodyLow, blob };
      if (fromCache && lastSnapshot) prepared.set(c, item);
    }
    const { blob } = item;

    for (const term of allTerms) {
      if (textHasTerm(blob, term)) df.set(term, (df.get(term) || 0) + 1);
    }
    loaded.push(item);
  }

  const N = Math.max(1, loaded.length);
  const idfFactor = (term) => {
    const d = df.get(term) || 0;
    if (!d) return 1.0;
    const rawIdf = Math.log((N + 1) / (d + 0.5)) / Math.log(N + 1);
    return 0.55 + 1.45 * Math.max(0, Math.min(1, rawIdf));
  };

  const asciiWords = words.filter((w) => /^[a-z][a-z0-9._:-]{1,}$/i.test(w));

  const results = [];
  for (const item of loaded) {
    const { c, fmKind, titleLow, relLow, awLow, tagsJoined, bodyLow, blob } = item;
    let score = 0;
    let matchedWords = 0;
    let directStrongWords = 0;
    let synStrongWords = 0;
    let specificStrongWords = 0;
    let weakStrongHits = 0;
    let weakSupportedWords = 0;
    let languageHit = false;
    const matchedAsciiSet = new Set();

    for (const w of words) {
      const f = idfFactor(w);
      let directStrong = false;
      let directAny = false;
      if (textHasTerm(titleLow, w)) { score += 26 * f; directStrong = true; directAny = true; }
      if (textHasTerm(tagsJoined, w)) { score += 18 * f; directStrong = true; directAny = true; }
      if (textHasTerm(awLow, w)) { score += 17 * f; directStrong = true; directAny = true; }
      if (textHasTerm(relLow, w)) { score += 12 * f; directAny = true; }
      if (textHasTerm(bodyLow, w)) { score += 6 * f; directAny = true; }

      let synStrong = false;
      let synAny = false;
      for (const sw of (tax.strictMap.get(w) || [])) {
        const sf = idfFactor(sw);
        if (textHasTerm(titleLow, sw)) { score += 15 * sf; synStrong = true; synAny = true; }
        if (textHasTerm(tagsJoined, sw) || textHasTerm(awLow, sw)) { score += 11 * sf; synStrong = true; synAny = true; }
        if (!synStrong && textHasTerm(bodyLow, sw)) { score += 3 * sf; synAny = true; }
      }

      if (directStrong) {
        directStrongWords += 1;
        if (!tax.genericSet.has(w)) specificStrongWords += 1;
      } else if (synStrong) {
        synStrongWords += 0.75;
        if (!tax.genericSet.has(w)) specificStrongWords += 1;
      }

      if (directAny || synAny) {
        if (w === '中文') languageHit = true;
        matchedWords += 1;
        if (/^[a-z][a-z0-9._:-]{1,}$/i.test(w)) matchedAsciiSet.add(w);
      } else {
        const weakCandidates = tax.weakMap.get(w) || [];
        if (weakCandidates.some((wt) => textHasTerm(titleLow, wt) || textHasTerm(tagsJoined, wt) || textHasTerm(awLow, wt))) {
          weakSupportedWords += 1;
        }
      }
    }

    if (words.length > 1 && matchedWords === words.length) score += 20;

    for (const wt of weakTerms) {
      const wf = idfFactor(wt);
      let wHit = false;
      if (textHasTerm(titleLow, wt)) { score += 6 * wf; wHit = true; }
      if (textHasTerm(tagsJoined, wt) || textHasTerm(awLow, wt)) { score += 5 * wf; wHit = true; }
      else if (!wHit && textHasTerm(bodyLow, wt)) { score += 1.5 * wf; }
      if (wHit) weakStrongHits += 1;
    }

    for (const bg of bigrams) {
      if (titleLow.includes(bg) || tagsJoined.includes(bg) || awLow.includes(bg)) score += 3;
      else if (bodyLow.includes(bg)) score += 1.5;
    }

    // A preference for writing in Chinese is not a match for every Chinese-language problem.
    if (languageHit && words.length > 1 && matchedWords === 1 && !weakStrongHits && !topic) continue;
    const topicMatch = Boolean(topic && c.project && c.tags.includes(topic));
    if (topicMatch) score += 45;
    if ((words.length > 0 || synonyms.length > 0 || weakTerms.length > 0) && score === 0) continue;

    if (c.tier === 3) score += 6;
    else if (c.tier === 2) score += 2;
    if (c.status === 'approved') score += 4;
    if (c.verifiedAt) score += 3;
    if (c.isArchived) score -= 8;
    if (c.isRetired) score -= 45;

    const nwLow = String(c.notWhen || '').trim().toLowerCase();
    const hasAppliesWhen = Boolean(String(c.appliesWhen || '').trim());
    let notWhenSuppressed = false;
    if (nwLow && words.length > 0) {
      const posIdentity = `${titleLow}\n${tagsJoined}\n${awLow}`;
      const nwParsed = (c.notWhenParsed && Array.isArray(c.notWhenParsed.words) && Array.isArray(c.notWhenParsed.bigrams))
        ? c.notWhenParsed
        : expandSearchTerms(nwLow, tagVocab, tax);
      const nwDiffWords = nwParsed.words.filter((w) => !textHasTerm(posIdentity, w));
      const nwDiffWordHits = nwDiffWords.filter((w) => words.includes(w));
      const nwDiffSpecificHits = nwDiffWordHits.filter((w) => !tax.genericSet.has(w));
      const nwDiffBigrams = nwParsed.bigrams.filter((bg) => !posIdentity.includes(bg));
      const nwBigramHits = nwDiffBigrams.filter((bg) => bigrams.includes(bg));
      const nwPhrases = nwLow.match(NW_PHRASE_RE) || [];
      const qLow = qStr.toLowerCase();
      const nwPhraseHit = nwPhrases.some((ph) => ph.length >= 4 && !QUERY_STOP.has(ph) && !posIdentity.includes(ph) && qLow.includes(ph));
      const shortExclusion = /^[\u4e00-\u9fff]{2,3}$/.test(nwLow) && qLow.includes(nwLow);
      if (shortExclusion || nwDiffSpecificHits.length >= 1 || nwDiffWordHits.length >= 2 || nwBigramHits.length >= 2 || nwPhraseHit) {
        notWhenSuppressed = true;
        score = Math.max(1, score * 0.35 - 18);
      }
    }

    const strongHits = Math.floor(directStrongWords + synStrongWords);
    const unmatchedAscii = asciiWords.filter((aw) => !matchedAsciiSet.has(aw) && !textHasTerm(blob, aw)).length;
    const matchedAsciiRatio = asciiWords.length > 0 ? (asciiWords.length - unmatchedAscii) / asciiWords.length : 1;
    const totalConceptSupport = matchedWords + weakSupportedWords;
    const wordCoverage = words.length > 0 ? totalConceptSupport / words.length : 1;

    const boundary = versionDecision(c, suppliedVersions, qStr, symptomTerms, textHasTerm);
    if (boundary === 'not_when' || boundary === 'version_mismatch') {
      if (!notWhenSuppressed) score = Math.max(1, score * 0.35 - 18);
      notWhenSuppressed = true;
    }
    const directMatch =
      score >= 42 &&
      strongHits >= 1 &&
      matchedAsciiRatio >= 0.5 &&
      (
        (strongHits >= 2 && (specificStrongWords >= 2 || (unmatchedAscii === 0 && wordCoverage >= (specificStrongWords >= 1 ? 0.5 : 0.75)))) ||
        (specificStrongWords >= 1 && score >= 48 && wordCoverage >= 0.4 && (matchedWords >= 2 || words.length <= 2) && (unmatchedAscii === 0 || specificStrongWords >= 2)) ||
        (weakStrongHits >= 1 && unmatchedAscii === 0 && totalConceptSupport >= words.length)
      );
    const projectMatch = topicMatch && c.kind === 'project' && !suppliedVersions.length &&
      c.appliesWhen === 'Working in project ' + scope && !c.notWhen && unmatchedAscii === 0;
    const autoRecall = Boolean(!boundary && c.status === 'approved' && hasAppliesWhen &&
      !notWhenSuppressed && (directMatch || projectMatch));

    const excluded = c.isRetired || c.isArchived || notWhenSuppressed;
    const reason = c.isRetired || c.isArchived ? c.status
      : notWhenSuppressed ? (boundary === 'version_mismatch' ? boundary : 'not_when')
        : c.status !== 'approved' ? 'not_approved'
          : !hasAppliesWhen ? 'missing_scope'
            : boundary || (autoRecall ? 'strong_match' : 'insufficient_evidence');
    results.push({
      rel: c.rel,
      project: c.project || undefined,
      topicMatch,
      decision: excluded ? 'excluded' : autoRecall ? 'auto' : 'review',
      reason,
      title: c.title,
      kind: fmKind || undefined,
      status: c.status,
      tier: c.tier,
      tags: c.tags,
      applies_when: c.appliesWhen || undefined,
      not_when: c.notWhen || undefined,
      ...(notWhenSuppressed ? { notWhenSuppressed: true } : {}),
      verified_at: c.verifiedAt || undefined,
      superseded_by: c.supersededBy || undefined,
      updated: c.updated,
      score: Math.round(score * 10) / 10,
      strongHits,
      specificStrongHits: specificStrongWords,
      weakHits: weakStrongHits,
      matchedWords,
      wordCount: words.length,
      unmatchedAscii,
      autoRecall,
      card: c,
    });
  }

  // Two competing project decisions should lead to a choice, never silent injection.
  if (topic) {
    const matching = results.filter(r => r.topicMatch && r.status === 'approved' && r.decision !== 'excluded');
    if (matching.length > 1) for (const row of matching) {
      row.autoRecall = false;
      row.decision = 'review';
      row.reason = 'multiple_rules';
    }
  }
  results.sort((a, b) => Number(a.decision === 'excluded') - Number(b.decision === 'excluded')
    || b.score - a.score || (a.updated === b.updated ? 0 : (b.updated || '').localeCompare(a.updated || ''))
    || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const snippetTerms = [...allTerms, ...bigrams];
  return {
    query: qStr,
    fromCache,
    totalMatches: results.length,
    results: results.slice(0, maxLimit).map(({ card, ...row }) => {
      const correction = latestCorrection(card.body);
      return { ...row, tags: [...row.tags], ...(correction && { corrected: true }),
        snippet: correction ? correction.slice(0, 180) : buildSnippet(card, snippetTerms) };
    }),
  };
}

export { searchVaultCards as searchMemory };

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const explain = argv.includes('--explain');
  const includeRetired = argv.includes('--include-retired');
  const projectIdx = argv.indexOf('--project');
  if (projectIdx >= 0 && (!argv[projectIdx + 1] || argv[projectIdx + 1].startsWith('--'))) {
    console.error('Missing --project value');
    process.exit(2);
  }
  const project = projectIdx === -1 ? undefined : argv[projectIdx + 1];
  const limitIdx = argv.indexOf('--limit');
  const limit = limitIdx >= 0 && argv[limitIdx + 1] ? parseIntParam(argv[limitIdx + 1], 8, { min: 1 }) : 8;
  const queryParts = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json' || argv[i] === '--explain' || argv[i] === '--include-retired') continue;
    if (argv[i] === '--limit' || argv[i] === '--project') { i++; continue; }
    queryParts.push(argv[i]);
  }
  const res = searchVaultCards({ project, query: queryParts.join(' '), includeRetired, limit });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`Query: ${res.query} (${res.totalMatches} matches, fromCache=${res.fromCache})`);
    for (const r of res.results) {
      console.log(`- [${'★'.repeat(r.tier || 3)}] (${r.score}) ${r.rel} — ${r.title}`);
      if (explain) console.log(`  ${r.decision} (${r.reason})${r.project ? ' · ' + r.project : ''}`);
      if (r.applies_when) console.log(`  applies_when: ${r.applies_when}`);
      if (explain && r.not_when) console.log(`  not_when: ${r.not_when}`);
      if (explain && r.snippet && r.decision !== 'excluded') console.log('  ' + r.snippet);
    }
  }
}
