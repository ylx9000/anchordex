#!/usr/bin/env node
// memory-harvest.mjs — Scans recent Claude Code, Codex, Antigravity, and DSH sessions for missed card candidates
// Usage: node memory-harvest.mjs [--days 3] [--min-score 2] [--client all|claude|codex|antigravity|dsh] [--limit 15] [--json]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { VAULT, walk, parseCard, isVaultCard, parseIntParam, writeFileAtomic } from './memory-lib.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const DAYS = parseIntParam(arg('--days', ''), 3);
const MIN = parseIntParam(arg('--min-score', ''), 2, { min: 0 });
const LIMIT = parseIntParam(arg('--limit', ''), 15);
const CLIENT = arg('--client', 'all').toLowerCase();
const OUT = arg('--out', '');
const AS_JSON = argv.includes('--json');

const HOME = os.homedir();
const CLAUDE_ROOT = process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, 'projects') : path.join(HOME, '.claude', 'projects');
const CODEX_ROOT = path.join(HOME, '.codex', 'sessions');
const CODEX_IDX = path.join(HOME, '.codex', 'session_index.jsonl');
const AGY_BRAIN = path.join(HOME, '.gemini', 'antigravity', 'brain');
const AGY_ANN = path.join(HOME, '.gemini', 'antigravity', 'annotations');
const DSH_ROOT = path.join(HOME, '.dsh', 'sessions');
const ZSTD_MAGIC = [0x28, 0xB5, 0x2F, 0xFD];
const NL = '\n';
const CUT = Date.now() - DAYS * 86400000;

const NEG = /^(no[,.\s]|not\s|wrong|stop|don't|do not|still\s+(broken|failing|not)|why\s+(did|does|is)|不是|别|不要|不用|还是|没有|错了|不对|不行|算了|怎么|为什么)/i;
const NEG_WORD = /(still\s+(broken|failing|not working|same)|doesn't work|did not work|wrong approach|you missed|还是不行|和以前没区别|没有变化|没生效|不奏效|搞错了|搞反了|重新检查)/i;
const POS = /^(perfect|works|worked|looks good|great|nice|that's it|keep it this way|就这样|可以了|没问题|完美|搞定|太好了|记住这个)[!！。.\s]*$/i;
const POS_STRONG = /(always do this|keep it this way|remember this|以后都这样|以后就这么|记住这个|就这样定)/i;

const warnings = [];
function warnOnce(msg) {
  if (!warnings.includes(msg)) warnings.push(msg);
}

function decodeZstd(p) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    warnOnce(`Skipped .zst/.zstd session logs: built-in zlib.zstdDecompressSync requires Node.js >= 22.15.0 (current: ${process.version}).`);
    return [];
  }
  const buf = fs.readFileSync(p);
  const offs = [];
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === ZSTD_MAGIC[0] && buf[i + 1] === ZSTD_MAGIC[1] && buf[i + 2] === ZSTD_MAGIC[2] && buf[i + 3] === ZSTD_MAGIC[3]) offs.push(i);
  }
  let all = '';
  for (let k = 0; k < offs.length; k++) {
    const s = offs[k], e = k + 1 < offs.length ? offs[k + 1] : buf.length;
    try { all += zlib.zstdDecompressSync(buf.subarray(s, e)).toString('utf8'); } catch {}
  }
  return all.split(NL).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function flat(c) {
  if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('');
  if (typeof c === 'string') return c;
  if (c && typeof c === 'object') {
    if (typeof c.text === 'string') return c.text;
    if (Array.isArray(c.parts)) return c.parts.map((p) => p?.text || '').join('');
    if (typeof c.user_input === 'string') return c.user_input;
  }
  return '';
}

function collectFiles(root, testFn, acc = []) {
  let ents = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    if (e.isSymbolicLink()) continue;
    const p = path.join(root, e.name);
    if (e.isDirectory()) collectFiles(p, testFn, acc);
    else if (e.isFile() && testFn(e.name, p)) {
      try { const st = fs.statSync(p); if (st.mtimeMs >= CUT) acc.push({ p, mtime: st.mtime }); } catch {}
    }
  }
  return acc;
}

const results = [];

// 1) Claude Code (~/.claude/projects/**/*.jsonl)
if (CLIENT === 'all' || CLIENT === 'claude') {
  for (const f of collectFiles(CLAUDE_ROOT, (name) => name.endsWith('.jsonl'))) {
    let recs = [];
    try {
      recs = fs.readFileSync(f.p, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { continue; }
    if (!recs.length) continue;
    const id = path.basename(f.p, '.jsonl');
    let title = '';
    const corrections = [], praises = [], failTurns = [], cleanTurns = [];
    let curTurn = 0, curFail = 0, curTools = 0;
    const errTexts = Object.create(null);
    const flush = () => {
      if (!curTurn) return;
      if (curFail >= 2) failTurns.push({ turn: curTurn, fails: curFail });
      if (curTools >= 8 && curFail === 0) cleanTurns.push({ turn: curTurn, tools: curTools });
      curFail = 0; curTools = 0;
    };
    for (const r of recs) {
      if (r.type === 'user' && r.message && !r.isMeta) {
        const blocks = Array.isArray(r.message.content) ? r.message.content : [];
        const hasToolResult = blocks.some((b) => b?.type === 'tool_result');
        if (hasToolResult) {
          for (const b of blocks) {
            if (b?.type === 'tool_result') {
              curTools++;
              if (b.is_error) {
                curFail++;
                const msg = flat(b.content).replace(/\s+/g, ' ').slice(0, 120);
                if (msg) errTexts[msg] = (errTexts[msg] || 0) + 1;
              }
            }
          }
          continue;
        }
        const t = flat(r.message.content).trim();
        if (!t || t.startsWith('<')) continue;
        flush();
        curTurn++;
        if (!title) title = t.replace(/\s+/g, ' ').slice(0, 48);
        if (t.length < 220 && (NEG.test(t) || NEG_WORD.test(t))) corrections.push(t.replace(/\s+/g, ' '));
        if (t.length <= 60 && POS.test(t) && !NEG_WORD.test(t)) praises.push((POS_STRONG.test(t) ? '[strong] ' : '') + t.replace(/\s+/g, ' '));
      }
    }
    flush();
    const repeatErrs = Object.keys(errTexts).filter((k) => errTexts[k] >= 2).map((k) => ({ text: k, n: errTexts[k] }));
    const posScore = praises.length + cleanTurns.length * 2;
    const score = corrections.length + failTurns.length * 2 + repeatErrs.length * 2;
    if (score >= MIN) {
      results.push({
        client: 'claude', id, title: title || id, mtime: f.mtime.toISOString().slice(0, 16).replace('T', ' '),
        score, corrections: corrections.length, failTurns: failTurns.length, repeatErrs: repeatErrs.length,
        praises: praises.length, cleanTurns: cleanTurns.length, posScore,
        corrSample: corrections.slice(0, 8), errSample: repeatErrs.slice(0, 4), posSample: praises.slice(0, 6),
      });
    }
  }
}

// 2) Antigravity (~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl)
if (CLIENT === 'all' || CLIENT === 'antigravity') {
  let convDirs = [];
  try { convDirs = fs.readdirSync(AGY_BRAIN, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch {}
  for (const cid of convDirs) {
    const logsDir = path.join(AGY_BRAIN, cid, '.system_generated', 'logs');
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');
    const compactPath = path.join(logsDir, 'transcript.jsonl');
    const trPath = fs.existsSync(fullPath) ? fullPath : compactPath;
    if (!fs.existsSync(trPath)) continue;
    let st;
    try { st = fs.statSync(trPath); if (st.mtimeMs < CUT) continue; } catch { continue; }
    let recs = [];
    try { recs = fs.readFileSync(trPath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { continue; }
    if (!recs.length) continue;

    let title = '';
    try {
      const ann = fs.readFileSync(path.join(AGY_ANN, cid + '.pbtxt'), 'utf8');
      const tm = ann.match(/title:\s*"((?:[^"\\]|\\.)*)"/);
      if (tm) title = tm[1].replace(/\\"/g, '"');
    } catch {}

    const corrections = [], praises = [], failTurns = [], cleanTurns = [];
    let curTurn = 0, curFail = 0, curTools = 0;
    const errTexts = Object.create(null);
    const flush = () => {
      if (!curTurn) return;
      if (curFail >= 2) failTurns.push({ turn: curTurn, fails: curFail });
      if (curTools >= 8 && curFail === 0) cleanTurns.push({ turn: curTurn, tools: curTools });
      curFail = 0; curTools = 0;
    };

    for (const r of recs) {
      if (r.type === 'USER_INPUT') {
        if (r.source && r.source !== 'USER_EXPLICIT') continue;
        flush();
        curTurn++;
        let rawText = flat(r.content);
        const reqParts = [...rawText.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)].map((m) => m[1].trim());
        if (reqParts.length) rawText = reqParts.join(' ');
        else if (/^(?:The following is a <SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>)/.test(rawText.trim())) continue;
        const t = rawText.replace(/<\/?USER_REQUEST>/g, '').trim();
        if (!t) continue;
        if (!title) title = t.replace(/\s+/g, ' ').slice(0, 48);
        if (t.length < 220 && (NEG.test(t) || NEG_WORD.test(t))) corrections.push(t.replace(/\s+/g, ' '));
        if (t.length <= 60 && POS.test(t) && !NEG_WORD.test(t)) praises.push((POS_STRONG.test(t) ? '[strong] ' : '') + t.replace(/\s+/g, ' '));
      } else if (r.type === 'PLANNER_RESPONSE') {
        const tcs = Array.isArray(r.tool_calls) ? r.tool_calls : [];
        curTools += tcs.length;
        for (const tc of tcs) {
          const errStr = tc && (tc.error || (tc.status && /ERR|FAIL/i.test(String(tc.status)) ? JSON.stringify(tc).slice(0, 120) : ''));
          if (errStr) {
            curFail++;
            const msg = String(errStr).replace(/\s+/g, ' ').slice(0, 120);
            errTexts[msg] = (errTexts[msg] || 0) + 1;
          }
        }
      } else if (r.type === 'GENERIC') {
        const genText = flat(r.content);
        const objErr = r.error || (r.isError === true ? (genText || 'Tool execution error') : '') ||
          (r.status && /ERR|FAIL/i.test(String(r.status)) ? JSON.stringify(r).slice(0, 120) : '');
        let matchedErr = objErr ? String(objErr) : '';
        if (!matchedErr && genText) {
          const exitM = genText.match(/Command exited with code [1-9]\d*[^\r\n]*/i);
          if (exitM) {
            matchedErr = exitM[0];
          } else {
            const prefixM = genText.match(/^(?:ERROR|Error|Exception|FATAL|Traceback \(most recent call last\)|Tool .*? failed|MCP error)\s*:[^\r\n]*/m);
            if (prefixM && !/^Showing lines \d+/m.test(genText)) matchedErr = prefixM[0];
          }
        }
        if (matchedErr) {
          curFail++;
          const msg = matchedErr.replace(/\s+/g, ' ').trim().slice(0, 120);
          if (msg) errTexts[msg] = (errTexts[msg] || 0) + 1;
        }
      }
    }
    flush();
    const repeatErrs = Object.keys(errTexts).filter((k) => errTexts[k] >= 2).map((k) => ({ text: k, n: errTexts[k] }));
    const posScore = praises.length + cleanTurns.length * 2;
    const score = corrections.length + failTurns.length * 2 + repeatErrs.length * 2;
    if (score >= MIN) {
      results.push({
        client: 'antigravity', id: cid, title: title || cid, mtime: st.mtime.toISOString().slice(0, 16).replace('T', ' '),
        score, corrections: corrections.length, failTurns: failTurns.length, repeatErrs: repeatErrs.length,
        praises: praises.length, cleanTurns: cleanTurns.length, posScore,
        corrSample: corrections.slice(0, 8), errSample: repeatErrs.slice(0, 4), posSample: praises.slice(0, 6),
      });
    }
  }
}

// 3) Codex (~/.codex/sessions/**/rollout-*.jsonl)
if (CLIENT === 'all' || CLIENT === 'codex') {
  const codexTitles = new Map();
  try {
    for (const line of fs.readFileSync(CODEX_IDX, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const o = JSON.parse(line);
      if (o?.id && o?.thread_name) codexTitles.set(o.id, o.thread_name);
    }
  } catch {}

  for (const f of collectFiles(CODEX_ROOT, (name) => /^rollout-.*\.(jsonl|jsonl\.zst)$/i.test(name))) {
    let recs = [];
    try {
      recs = f.p.endsWith('.zst')
        ? decodeZstd(f.p)
        : fs.readFileSync(f.p, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { continue; }
    if (!recs.length) continue;

    let sid = path.basename(f.p).replace(/\.jsonl(\.zst)?$/i, '');
    for (const r of recs) {
      if (r.type === 'session_meta' && (r.payload?.session_id || r.payload?.id)) {
        sid = r.payload.session_id || r.payload.id;
        break;
      }
    }
    let title = codexTitles.get(sid) || '';
    const corrections = [], praises = [], failTurns = [], cleanTurns = [];
    let curTurn = 0, curFail = 0, curTools = 0;
    const errTexts = Object.create(null);
    const flush = () => {
      if (!curTurn) return;
      if (curFail >= 2) failTurns.push({ turn: curTurn, fails: curFail });
      if (curTools >= 8 && curFail === 0) cleanTurns.push({ turn: curTurn, tools: curTools });
      curFail = 0; curTools = 0;
    };

    for (const r of recs) {
      if (r.type === 'event_msg' && r.payload?.type === 'task_started') {
        flush(); curTurn++;
      } else if (r.type === 'response_item' && r.payload?.type === 'message' && r.payload?.role === 'user') {
        const raw = flat(r.payload.content).trim();
        if (!raw || raw.startsWith('# AGENTS.md') || raw.startsWith('<environment_context>') || raw.startsWith('<permissions')) continue;
        if (!curTurn) curTurn = 1;
        if (!title) title = raw.replace(/\s+/g, ' ').slice(0, 48);
        if (raw.length < 220 && (NEG.test(raw) || NEG_WORD.test(raw))) corrections.push(raw.replace(/\s+/g, ' '));
        if (raw.length <= 60 && POS.test(raw) && !NEG_WORD.test(raw)) praises.push((POS_STRONG.test(raw) ? '[strong] ' : '') + raw.replace(/\s+/g, ' '));
      } else if (r.type === 'response_item' && r.payload?.type === 'function_call') {
        curTools++;
      } else if (r.type === 'response_item' && r.payload?.type === 'function_call_output') {
        const outStr = flat(r.payload.output);
        const exit = outStr.match(/^Process exited with code (-?\d+)\b/im);
        if (exit ? Number(exit[1]) !== 0 : /command timed out|Error:|Exception/i.test(outStr)) {
          curFail++;
          const cleaned = outStr.replace(/\s+/g, ' ').trim().slice(0, 120);
          if (cleaned) errTexts[cleaned] = (errTexts[cleaned] || 0) + 1;
        }
      }
    }
    flush();
    const repeatErrs = Object.keys(errTexts).filter((k) => errTexts[k] >= 2).map((k) => ({ text: k, n: errTexts[k] }));
    const posScore = praises.length + cleanTurns.length * 2;
    const score = corrections.length + failTurns.length * 2 + repeatErrs.length * 2;
    if (score >= MIN) {
      results.push({
        client: 'codex', id: sid, title: title || sid, mtime: f.mtime.toISOString().slice(0, 16).replace('T', ' '),
        score, corrections: corrections.length, failTurns: failTurns.length, repeatErrs: repeatErrs.length,
        praises: praises.length, cleanTurns: cleanTurns.length, posScore,
        corrSample: corrections.slice(0, 8), errSample: repeatErrs.slice(0, 4), posSample: praises.slice(0, 6),
      });
    }
  }
}

// 4) Optional DSH (~/.dsh/sessions/**/session.v*.jsonl.zstd)
if ((CLIENT === 'all' || CLIENT === 'dsh') && fs.existsSync(DSH_ROOT)) {
  for (const f of collectFiles(DSH_ROOT, (name) => /^session\.v[0-9]+\.jsonl\.zstd$/.test(name))) {
    let recs = [];
    try { recs = decodeZstd(f.p); } catch { continue; }
    if (!recs.length) continue;
    const id = path.basename(path.dirname(f.p));
    let title = '';
    for (const r of recs) if (r.type === 'session/title' && r.data?.title) title = r.data.title;
    const corrections = [], praises = [], failTurns = [], cleanTurns = [];
    let curFail = 0, curTurn = 0, curTools = 0;
    const errTexts = Object.create(null);
    for (const r of recs) {
      if (r.type === 'user/message') {
        if (r.data?.source?.kind && r.data.source.kind !== 'user') continue;
        const t = flat(r.data?.content).trim();
        if (!t || t.startsWith('<')) continue;
        curTurn++;
        if (t.length < 220 && (NEG.test(t) || NEG_WORD.test(t))) corrections.push(t.replace(/\s+/g, ' '));
        if (t.length <= 60 && POS.test(t) && !NEG_WORD.test(t)) praises.push((POS_STRONG.test(t) ? '[strong] ' : '') + t.replace(/\s+/g, ' '));
      } else if (r.type === 'tool/result') {
        curTools++;
        if (/"isError":true/.test(JSON.stringify(r.data || ''))) {
          curFail++;
          const msg = flat(r.data?.message?.content).replace(/\s+/g, ' ').slice(0, 120);
          if (msg) errTexts[msg] = (errTexts[msg] || 0) + 1;
        }
      } else if (r.type === 'turn/end') {
        if (curFail >= 2) failTurns.push({ turn: curTurn, fails: curFail });
        if (curTools >= 8 && curFail === 0) cleanTurns.push({ turn: curTurn, tools: curTools });
        curFail = 0; curTools = 0;
      }
    }
    const repeatErrs = Object.keys(errTexts).filter((k) => errTexts[k] >= 2).map((k) => ({ text: k, n: errTexts[k] }));
    const posScore = praises.length + cleanTurns.length * 2;
    const score = corrections.length + failTurns.length * 2 + repeatErrs.length * 2;
    if (score >= MIN) {
      results.push({
        client: 'dsh', id, title: title || id, mtime: f.mtime.toISOString().slice(0, 16).replace('T', ' '),
        score, corrections: corrections.length, failTurns: failTurns.length, repeatErrs: repeatErrs.length,
        praises: praises.length, cleanTurns: cleanTurns.length, posScore,
        corrSample: corrections.slice(0, 8), errSample: repeatErrs.slice(0, 4), posSample: praises.slice(0, 6),
      });
    }
  }
}

const escReg = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const homeVariants = [...new Set([HOME, HOME.replace(/\\/g, '/')])].filter(Boolean);
const homeRe = new RegExp(homeVariants.map(escReg).join('|'), process.platform === 'win32' ? 'gi' : 'g');
function redactSample(s) {
  return String(s || '')
    .replace(homeRe, '~')
    .replace(/\b(?:sk-[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[A-Za-z0-9_-]{12,})\b/g, '<redacted-secret>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer <redacted-secret>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<redacted-email>');
}

results.sort((a, b) => b.score - a.score);
const sliced = results.slice(0, LIMIT);
for (const r of sliced) {
  r.title = redactSample(r.title);
  r.corrSample = (r.corrSample || []).map(redactSample);
  r.errSample = (r.errSample || []).map((e) => ({ ...e, text: redactSample(e.text) }));
  r.posSample = (r.posSample || []).map(redactSample);
}

const STOP = new Set(['the', 'a', 'of', 'and', 'to', 'for', 'in', 'on', 'with', 'how', '的', '了', '和', '在', '是']);
const tokenize = (s) => [...new Set(String(s).toLowerCase().split(/[^\w\u4e00-\u9fff]+/).filter((w) => w.length >= 2 && !STOP.has(w)))];

// Deduplicate against active and archived vault cards (skip superseded/reverted)
const cardTokens = [];
for (const fp of walk(VAULT, [])) {
  const rel = path.relative(VAULT, fp).replace(/\\/g, '/');
  if (!isVaultCard(rel)) continue;
  let txt = '';
  try { txt = fs.readFileSync(fp, 'utf8').slice(0, 800); } catch {}
  const fm = parseCard(txt).fm || {};
  if (fm.status === 'superseded' || fm.status === 'reverted') continue;
  cardTokens.push({ rel, tokens: tokenize(path.basename(fp, '.md') + ' ' + String(fm.title || '')) });
}

for (const r of sliced) {
  const words = new Set([...tokenize(r.title), ...tokenize((r.corrSample || []).join(' ')).slice(0, 12)]);
  const hits = [];
  for (const c of cardTokens) {
    const hit = [...words].filter((w) => c.tokens.some((h) => h === w || (w.length >= 4 && h.includes(w))));
    if (hit.length >= 2) hits.push(`${c.rel}(${hit.slice(0, 3).join(',')})`);
    if (hits.length >= 3) break;
  }
  if (hits.length) r.covered = hits;
}

if (AS_JSON) {
  console.log(JSON.stringify({
    generatedAt: new Date().toISOString(),
    days: DAYS,
    client: CLIENT,
    ...(warnings.length ? { warnings } : {}),
    sessions: sliced,
  }, null, 1));
} else {
  const outLines = [
    `# Session Harvest Candidates (last ${DAYS}d, client=${CLIENT}, minScore=${MIN})`,
    '',
    ...(warnings.length ? warnings.map((w) => `> Warning: ${w}`).concat(['']) : []),
    `Found ${sliced.length} candidate sessions.`,
    '',
  ];
  for (const r of sliced) {
    outLines.push(`## [${r.client.toUpperCase()} | score=${r.score}] ${r.title}`);
    outLines.push(`- id: ${r.id} | mtime: ${r.mtime}`);
    if (r.covered?.length) outLines.push(`- Potentially covered by: ${r.covered.join(', ')}`);
    outLines.push(`- corrections=${r.corrections}, failTurns=${r.failTurns}, repeatErrs=${r.repeatErrs}, praises=${r.praises}`);
    outLines.push('');
  }
  const text = outLines.join('\n');
  if (OUT) {
    writeFileAtomic(OUT, text);
    console.log(`HARVEST_WRITTEN: ${OUT} (${sliced.length} sessions)`);
  } else {
    console.log(text);
  }
}
