#!/usr/bin/env node
// memory-verify.mjs — Verifies concrete file paths, line numbers, live counts, and superseded_by links inside vault cards
// Usage: node memory-verify.mjs <card-rel-path> [--verbose] [--json] | --all [--strict] [--limit N] [--json]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isMainModule, checkReplacement, VAULT, walk, parseCard, isVaultCard, safeResolveRel, parseIntParam } from './memory-lib.mjs';

const HOME = os.homedir();
const INDEXF = path.join(VAULT, '00-System', 'INDEX.md');
const ARGV = isMainModule(import.meta.url) ? process.argv.slice(2) : [];
let AS_JSON = false;
let ALL = false;
let VERBOSE = false;
let STRICT = false;
let LIMIT = 30;
let TARGET = '';

for (let i = 0; i < ARGV.length; i++) {
  const a = ARGV[i];
  if (a === '--json') AS_JSON = true;
  else if (a === '--all') ALL = true;
  else if (a === '--verbose') VERBOSE = true;
  else if (a === '--strict') STRICT = true;
  else if (a === '--limit' && i + 1 < ARGV.length) LIMIT = parseIntParam(ARGV[++i], 30);
  else if (a === '--' && i + 1 < ARGV.length && !TARGET) TARGET = ARGV[++i];
  else if (!a.startsWith('--') && !TARGET) TARGET = a;
}

const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const lineCount = (t) => (t.endsWith('\n') ? t.split('\n').length - 1 : t.split('\n').length);
const num = (s) => Number(String(s).replace(/,/g, ''));

const HIST_RE = /(未验证|未复核|未核实|无法核对|待复核|存疑|未确认|已失效|已作废|已过期|已不在盘|已不在本机|实测更正|就地更正|改前|当时|旧记|旧值|原先|备份|历史|曾经|快照|before|unverified|untested|outdated|deprecated|removed|historical|corrected|deduced)/i;
const EXAMPLE_RE = /(例如|示例|错误路径|演示|形如|placeholder|undefined|null|example|sample)/i;
const isPlaceholder = (s) => /[<>*?]|示例|例如|xxx|NNN|TODO|undefined|null|(^|[\\/])Temp([\\/]|$)|\/tmp\/|example\./i.test(s)
  || /\.\.\.|…/.test(s) || /^[A-Za-z]:\\path\\/i.test(s) || /\\path\\/i.test(s) || /^\/path\/to\//i.test(s)
  || /\{[^}]*$/.test(s) || /\{[^}]*,[^}]*\}/.test(s)
  || /[\\/][a-z]\.(?:mjs|cjs|js|ts|ps1|py|txt|json|ya?ml)$/i.test(s)
  || /[\\/](?:\$[A-Za-z_]\w*|\$\{[^}]+\})(?:[\\/]|$)/.test(s);

function lineAt(body, idx) {
  let start = 0, no = 0;
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) !== 10) continue;
    if (idx <= i) return { line: body.slice(start, i).replace(/\r$/, ''), no, col: idx - start };
    start = i + 1;
    no++;
  }
  const tail = body.slice(start);
  return { line: tail.replace(/\r$/, ''), no, col: Math.min(idx - start, tail.replace(/\r$/, '').length) };
}

// Only the original claim is historical. Always check the replacement.
function currentBody(body) {
  const claims = new Set();
  const current = [];
  const original = [];
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^> \*\*[^*]+ CORRECTION\*\*: Claim "(.*?)" -> Verified "(.*)"\.$/);
    if (!match) {
      if (!line.startsWith('> Verification cmd:')) original.push(line);
      continue;
    }
    // Newest first. A later correction can replace a previous replacement.
    if (!claims.has(match[1]) && !claims.has(match[2])) current.push(match[2]);
    claims.add(match[1]);
  }
  if (!claims.size) return body;
  let remaining = original.join('\n');
  for (const claim of claims) {
    if (!claim) continue;
    const escaped = claim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // An old line number must not hide a longer number or a different range.
    remaining = remaining.replace(new RegExp('(?<![\\w/.-])' + escaped + '(?![\\w/:-])', 'g'), '');
  }
  return [...current, remaining].join('\n\n');
}

const expandPath = (p) => {
  let q = String(p).trim().replace(/^["'（(]+/, '').replace(/["'）),。;；]+$/, '');
  q = q.replace(/^~[\\/]/, HOME + path.sep);
  q = q.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m0, n) => (process.env[n] !== undefined ? process.env[n] : m0));
  q = q.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m0, n) => (process.env[n] !== undefined ? process.env[n] : m0));
  q = q.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (m0, n) => (process.env[n] !== undefined ? process.env[n] : m0));
  q = q.replace(/^~(?=[\\/]|$)/, HOME);
  return q.replace(/\//g, path.sep);
};

const driveOk = Object.create(null);
function isFsPath(raw) {
  const r = expandPath(String(raw));
  if (/%[A-Za-z_][A-Za-z0-9_]*%|\$env:/i.test(r)) return 'unresolved';
  const dm = r.match(/^([A-Za-z]):/);
  if (dm) {
    const d = dm[1].toUpperCase();
    if (driveOk[d] === undefined) { try { fs.accessSync(d + ':\\'); driveOk[d] = true; } catch { driveOk[d] = false; } }
    return driveOk[d] ? 'ok' : 'nodrive';
  }
  if (/^\\\\/.test(r)) return 'notlocal';
  if (path.isAbsolute(r)) return 'ok';
  return 'notlocal';
}
const existsCache = new Map();
const lineCounts = new Map();
const exists = (p) => {
  if (existsCache.has(p)) return existsCache.get(p);
  let ok = false;
  try { fs.accessSync(p); ok = true; } catch {}
  existsCache.set(p, ok);
  return ok;
};

function paraCtx(body, idx) {
  const start = body.lastIndexOf('\n\n', idx);
  const end = body.indexOf('\n\n', idx);
  return body.slice(start < 0 ? 0 : start + 2, end < 0 ? undefined : end);
}

let vaultIdx = null;
function findByBase(name) {
  if (vaultIdx === null) vaultIdx = walk(VAULT, []);
  const low = String(name).toLowerCase();
  return vaultIdx.filter((f) => path.basename(f).toLowerCase() === low);
}

function findFile(raw) {
  if (isPlaceholder(raw)) return { kind: 'placeholder' };
  const r = String(raw).trim();
  const cands = [expandPath(r), path.join(VAULT, r.replace(/\//g, path.sep))];
  for (const c of cands) {
    if (exists(c)) {
      try { if (!fs.statSync(c).isDirectory()) return { kind: 'ok', file: c, via: 'exact' }; } catch {}
    }
  }
  if (!/[\\/]/.test(r)) {
    const hits = findByBase(path.basename(r));
    if (hits.length >= 1) return { kind: 'ok', file: hits[0], via: 'basename' };
  }
  const ex0 = expandPath(r);
  if (/^[A-Za-z]:/.test(ex0) && !/%[A-Za-z_][A-Za-z0-9_]*%|\$env:/i.test(ex0)) return { kind: 'missing' };
  if (path.isAbsolute(ex0) || /^(~|\$env:|%USERPROFILE%|\/(?:Users|home|etc|opt|usr|var)\/|[A-Za-z]:)/.test(r)) return { kind: 'missing' };
  return { kind: /[\\/]/.test(r) ? 'relative' : 'bare' };
}

function liveFacts(filesList = null) {
  const i = read(INDEXF) || '';
  const files = filesList || walk(VAULT, []);
  if (vaultIdx === null) vaultIdx = files;
  const cards = files.filter((f) => isVaultCard(path.relative(VAULT, f)));
  return {
    index: { chars: i.length, bytes: Buffer.byteLength(i, 'utf8') },
    vault: { cards: cards.length, files: files.length },
  };
}

function verifyCard(rel, facts, candidate) {
  const { norm, abs } = safeResolveRel(rel);
  rel = norm;
  const text = candidate ?? read(abs);
  if (text === null) return { rel, fail: [{ kind: 'path', msg: 'Card not readable: ' + abs }], info: [], unknown: 0, checks: 0 };
  const p = parseCard(text);
  const fm = p.fm || {};
  const body = currentBody(p.body.replace(/\r\n/g, '\n'));
  const fail = [], info = [];
  let unknown = 0, checks = 0;

  const isRetired = (fm.status === 'superseded' || fm.status === 'reverted');
  if (fm.status === 'superseded') {
    checks++;
    const problem = checkReplacement(rel, fm.superseded_by);
    if (problem) fail.push({ kind: 'supersede', msg: problem, permanent: true });
  }

  if (!String(fm.applies_when || '').trim() && !isRetired) {
    info.push({ kind: 'scope', msg: 'Missing applies_when field' });
  }

  const noted = (idx) => {
    if (STRICT) return '';
    const seg = paraCtx(body, idx);
    return HIST_RE.test(seg) ? 'hist' : (EXAMPLE_RE.test(seg) ? 'example' : '');
  };

  // 1) file:line anchors
  const seenFl = Object.create(null);
  let m;
  const RE_FL = /([\w.\-\/\\]+\.(?:md|mjs|cjs|js|ts|json|ya?ml|ps1|py|go|rs|sh|cfg|txt|log|ini))\s*[:：]\s*(\d+)(?:\s*[-–~至]\s*(\d+))?/g;
  while ((m = RE_FL.exec(body))) {
    const raw = m[1], s = Number(m[2]);
    const end = m[3] ? Number(m[3]) : s;
    const flKey = raw + ':' + s + '-' + end; if (seenFl[flKey]) continue; seenFl[flKey] = 1;
    if (isPlaceholder(raw)) { unknown++; continue; }
    checks++;
    const why = noted(m.index);
    const f = findFile(raw);
    if (f.kind === 'bare' || f.kind === 'relative' || f.kind === 'placeholder') { unknown++; continue; }
    if (f.kind === 'missing') {
      if (why) info.push({ kind: 'file', msg: `${raw} missing (${why})` });
      else fail.push({ kind: 'file', msg: `${raw} not found on disk`, fix: 'Fix path or mark historical/unverified', anchor: raw, idx: m.index });
      continue;
    }
    if (!lineCounts.has(f.file)) {
      const ft = read(f.file);
      lineCounts.set(f.file, ft === null ? null : lineCount(ft));
    }
    const n = lineCounts.get(f.file);
    if (n === null) { unknown++; continue; }
    if (s < 1 || end < s || end > n) {
      const msg = `${m[0]} out of range (actual ${n} lines)`;
      if (why) info.push({ kind: 'line', msg });
      else fail.push({ kind: 'line', msg, fix: 'Update line number or cite heading', anchor: m[0], idx: m.index });
    } else if (VERBOSE) info.push({ kind: 'line', msg: `${raw}:${s}/${n} ok` });
  }

  // 2) Explicit local filesystem paths
  const P_START = /(~[\\/]|\$env:[A-Za-z_]+[\\/]|%[A-Za-z_]+%[\\/]|[A-Za-z]:[\\/]|(?<![\w.:/])\/(?=[\w.-]+\/))/g;
  const HARD_STOP = /["'\u0060;|\]}\r\n]/;
  function longRaw(start) {
    let end = start;
    while (end < body.length) {
      const ch = body[end];
      if (HARD_STOP.test(ch)) break;
      const cp = ch.charCodeAt(0);
      if (cp >= 0x3000 && cp <= 0x303f) break;
      if (cp >= 0xff00 && cp <= 0xffef) break;
      if (ch === ' ' && /^[A-Za-z]:[\\/]/.test(body.slice(end + 1, end + 4))) break;
      if (ch === ' ' && body[end + 1] === '-') break;
      if (end - start > 240) break;
      end++;
    }
    return body.slice(start, end);
  }
  const stripTail = (q) => String(q)
    .replace(/["'\u0060)\]}\s,;]+$/, '')
    .replace(/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+$/, '')
    .replace(/[，。；、！？：]+$/, '')
    .replace(/:\d+(?:-\d+)?$/, '');

  function candidatesOf(long) {
    const out = [];
    const push = (x) => { const y = stripTail(x); if (y.length > 4 && out.indexOf(y) < 0) out.push(y); };
    push(long);
    const rp = long.lastIndexOf(')'); if (rp > 4) push(long.slice(0, rp));
    const rb = long.lastIndexOf(']'); if (rb > 4) push(long.slice(0, rb));
    const lp = long.indexOf('('); if (lp > 4 && !/^\([^)]*\)[\\/]/.test(long.slice(lp))) push(long.slice(0, lp));
    const sp = long.indexOf(' '); if (sp > 4) push(long.slice(0, sp));
    let cur = stripTail(long);
    for (let i = 0; i < 40 && cur.length > 4; i++) {
      push(cur);
      if (/\.[a-z0-9]{1,5}$/i.test(cur)) break;
      const next = stripTail(cur.replace(/[\u4e00-\u9fff]+$/, '').replace(/[\u3000-\u303f\uff00-\uffef]+$/, '').replace(/[\s,;:]+$/, '').replace(/["'\u0060)\]}]+$/, '').replace(/[\/\\]+$/, ''));
      if (next === cur || !next) break;
      cur = next;
    }
    return out;
  }
  const isOutputArg = (idx) => {
    const { line, col } = lineAt(body, idx);
    const before = line.slice(0, col);
    return /(--(json-)?out|--output|--save|--dest|Out-File|Set-Content|-o)[\s=]+["'`]?$/.test(before) || /[^<>]>[\s]*["'`]?$/.test(before);
  };
  const seenP = Object.create(null);
  P_START.lastIndex = 0;
  while ((m = P_START.exec(body))) {
    const long = longRaw(m.index);
    if (long.length < 5) continue;
    const cands = candidatesOf(long);
    let hit = null;
    for (const c of cands) {
      if (isFsPath(c) !== 'ok') continue;
      try { fs.accessSync(expandPath(c)); hit = c; break; } catch {}
    }
    const report = hit || cands[0] || '';
    if (report.length < 5 || isPlaceholder(report)) continue;
    if (/(^|[\\/])Temp([\\/]|$)/i.test(report) || /(^|[\\/])Temp([\\/]|$)/i.test(expandPath(report))) continue;
    if (isOutputArg(m.index) || seenP[report]) continue;
    seenP[report] = 1;
    if (isFsPath(report) !== 'ok') continue;
    checks++;
    if (hit) { if (VERBOSE) info.push({ kind: 'path', msg: hit + ' exists' }); continue; }
    const why = noted(m.index);
    if (why) { info.push({ kind: 'path', msg: `${report} missing (${why})` }); continue; }
    fail.push({ kind: 'path', msg: `${report} does not exist on disk`, fix: 'Verify path or mark historical/removed', anchor: report, idx: m.index });
  }

  // 3) Live card count assertions
  const SNAP_AFTER = /^[^\n]{0,20}?(当时|快照|旧值|原先|旧记|改前|当日|不是现状|非现状|snapshot|as of)/i;
  const reCards = /知识卡\s*(\d(?:[\d,]*\d)?)\s*张|(\d(?:[\d,]*\d)?)\s*张知识卡|\b(\d(?:[\d,]*\d)?)\s+vault\s+cards\b/gi;
  let mc;
  const seenCnt = Object.create(null);
  while ((mc = reCards.exec(body))) {
    const v = num(mc[1] || mc[2] || mc[3]);
    if (seenCnt[v]) continue;
    seenCnt[v] = true;
    checks++;
    if (v !== facts.vault.cards) {
      const { line, col } = lineAt(body, mc.index);
      if (SNAP_AFTER.test(line.slice(col))) {
        info.push({ kind: 'number', msg: `Card count ${v} vs ${facts.vault.cards} (snapshot)` });
      } else {
        fail.push({ kind: 'number', msg: `Card count ${v} != actual ${facts.vault.cards}`, fix: 'Mark as snapshot or omit dynamic count', anchor: String(v), idx: mc.index, live: true });
      }
    }
  }

  const kept = [];
  for (const f of fail) {
    if (!f.permanent && isRetired && !STRICT) {
      info.push({ kind: f.kind, msg: f.msg + ' (retired card)' });
      continue;
    }
    kept.push(f);
  }
  return { rel, fail: kept, info, unknown, checks };
}

function resetChecks() {
  existsCache.clear();
  lineCounts.clear();
  vaultIdx = null;
}

export function verifyCandidate(rel, text) {
  resetChecks();
  const facts = liveFacts();
  if (!fs.existsSync(safeResolveRel(rel).abs)) facts.vault.cards++;
  return verifyCard(rel, facts, text);
}

export function verifyTargets(rels) {
  resetChecks();
  const facts = liveFacts();
  return rels.map(rel => verifyCard(rel, facts));
}

function main() {
  const allWalked = ALL ? walk(VAULT, []) : null;
  const facts = liveFacts(allWalked);
  const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const listCards = () => (allWalked || walk(VAULT, [])).map((f) => path.relative(VAULT, f).replace(/\\/g, '/')).filter(isVaultCard);

  if (ALL) {
    const rels = listCards();
    const results = rels.map((r) => verifyCard(r, facts));
    const withFail = results.filter((r) => r.fail.length > 0);
    if (AS_JSON) {
      console.log(JSON.stringify({
        generatedAt: stamp, scanned: rels.length, failed: withFail.length,
        checks: results.reduce((n, r) => n + r.checks, 0),
        unknown: results.reduce((n, r) => n + r.unknown, 0),
        facts, cards: withFail.map(({ rel, fail }) => ({ rel, fail })),
      }, null, 1));
      return withFail.length ? 1 : 0;
    }
    console.log(`Memory Verify (--all): scanned=${rels.length}, failed=${withFail.length}`);
    for (const r of withFail.slice(0, LIMIT)) {
      console.log(`- FAIL ${r.rel}: ${r.fail.map((f) => f.msg).join(' | ')}`);
    }
    return withFail.length ? 1 : 0;
  }

  if (!TARGET) {
    console.log('Usage: node memory-verify.mjs <card-rel-path> [--verbose] [--json] | --all [--strict] [--json]');
    return 2;
  }

  let one;
  try {
    one = verifyCard(TARGET, facts);
  } catch (e) {
    console.error(e.message || String(e));
    return 2;
  }
  if (AS_JSON) {
    console.log(JSON.stringify(one, null, 1));
    return one.fail.length ? 1 : 0;
  }
  console.log(`=== Verify: ${one.rel} (checks=${one.checks}, fail=${one.fail.length}, info=${one.info.length}) ===`);
  for (const f of one.fail) console.log(`  FAIL [${f.kind}] ${f.msg}`);
  return one.fail.length ? 1 : 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
