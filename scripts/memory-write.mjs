// Shared by low-level writes and one-sentence capture. Commit only under the vault lock.
import fs from 'node:fs';
import path from 'node:path';
import { BACKUP_ROOT, isVaultCard, localDay, parseCard, projectId, safeResolveRel, writeFileAtomic } from './memory-lib.mjs';
import { runTool } from './run-tool.mjs';
import { verifyCandidate } from './memory-verify.mjs';
import { withVaultLock } from './vault-lock.mjs';

const VALID_KINDS = new Set(['env', 'mistake', 'tool', 'project', 'knowledge', 'relation', 'note', 'system', 'prompt']);
const ALLOWED_TOP_DIRS = new Set(['00-System', '02-Projects', '03-Knowledge', '05-Prompts', '07-Tools', '08-Mistakes', '10-Env', '20-Relation']);

const stripBom = (s) => String(s).replace(/^\uFEFF/, '');

function validateScope(text) {
  if (text.length < 4 || /^(?:todo|none|null|n\/a|待补充|无)$/i.test(text)) {
    throw new Error('applies_when must specify a concrete applicability condition');
  }
}

function yamlScalar(v) {
  const s = String(v ?? '').replace(/\r?\n/g, ' ').trim();
  if (!s) return '""';
  if (/[:#\[\]{},&*!|>'"%@`]|^\s|\s$/.test(s)) {
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  }
  return s;
}

export function commitWrite(args, dry = false) {
  const { norm, abs } = safeResolveRel(args?.rel);
  const topDir = norm.split('/')[0];
  if (!norm.endsWith('.md') || !ALLOWED_TOP_DIRS.has(topDir)) {
    throw new Error('Card path must be inside a category directory and end with .md: ' + norm);
  }
  if (!isVaultCard(norm)) {
    throw new Error('Cannot overwrite index/daily/noise artifact via memory_write: ' + norm);
  }
  const kind = String(args?.kind || '').trim().toLowerCase();
  if (!VALID_KINDS.has(kind)) throw new Error('Invalid kind; allowed: ' + [...VALID_KINDS].join(', '));
  const title = String(args?.title || '').trim();
  const appliesWhen = String(args?.applies_when || '').trim();
  const tags = Array.isArray(args?.tags) ? args.tags.map((t) => String(t).trim()).filter(Boolean) : [];
  const body = stripBom(String(args?.body || '')).replace(/\r\n/g, '\n').trim();
  if (!title || !appliesWhen || tags.length === 0 || !body) {
    throw new Error('title, tags[], applies_when, and body must all be non-empty');
  }
  validateScope(appliesWhen);
  if (/^---\r?\n/.test(body)) {
    throw new Error('body must not include YAML frontmatter (generated automatically)');
  }

  const existed = fs.existsSync(abs);
  if (existed && args?.overwrite !== true) {
    throw new Error(`Card already exists (${norm}). Use memory_correct or pass overwrite: true.`);
  }

  let created = localDay();
  let project = args.project === undefined ? '' : projectId(args.project);
  if (existed) {
    const oldText = fs.readFileSync(abs, 'utf8');
    const oldFm = parseCard(oldText).fm;
    if (oldFm?.project_id != null) {
      if (project && project !== oldFm.project_id) throw new Error('Cannot change project on overwrite');
      project = projectId(oldFm.project_id);
    }
    const rawCreated = oldFm?.created ? String(oldFm.created).trim().slice(0, 10) : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawCreated)) created = rawCreated;
  }

  const today = localDay();
  const status = ['approved', 'draft', 'pending', 'archived'].includes(args?.status) ? args.status : 'approved';
  const rawVerifiedAt = String(args?.verified_at ?? '').trim();
  let verifiedAt = '';
  let verifiedAtIgnoredDraft = false;
  if (rawVerifiedAt) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawVerifiedAt)) {
      throw new Error('verified_at must be a valid YYYY-MM-DD date');
    }
    const [vy, vm, vd] = rawVerifiedAt.split('-').map(Number);
    const dt = new Date(Date.UTC(vy, vm - 1, vd));
    if (dt.getUTCFullYear() !== vy || dt.getUTCMonth() !== vm - 1 || dt.getUTCDate() !== vd) {
      throw new Error('verified_at is not a valid calendar date: ' + rawVerifiedAt);
    }
    if (status !== 'draft') verifiedAt = rawVerifiedAt;
    else verifiedAtIgnoredDraft = true;
  }

  const fmLines = [
    '---',
    `kind: ${kind}`,
    `title: ${yamlScalar(title)}`,
    `tags: [${tags.map((t) => yamlScalar(t)).join(', ')}]`,
    `status: ${status}`,
    `created: ${created}`,
    `updated: ${today}`,
    `applies_when: ${yamlScalar(appliesWhen)}`,
  ];
  if (project) fmLines.push(`project_id: ${yamlScalar(project)}`);
  if (args?.not_when) fmLines.push(`not_when: ${yamlScalar(args.not_when)}`);
  if (verifiedAt) fmLines.push(`verified_at: ${verifiedAt}`);
  if (args?.evidence) fmLines.push(`evidence: ${yamlScalar(args.evidence)}`);
  fmLines.push('---');

  const fullText = fmLines.join('\n') + '\n\n' + body + '\n';
  return commitCandidate({ norm, abs, existed, fullText, dry, created, verifiedAtIgnoredDraft, verify: args.auto_verify !== false });
}

function commitCandidate({ norm, abs, existed, fullText, dry, created, verifiedAtIgnoredDraft, verify = true }) {
  let backupPath;
  const verifyReport = verify ? verifyCandidate(norm, fullText) : null;
  const verifyFailCount = verifyReport?.fail.length || 0;
  const verifyPassed = verifyReport ? verifyFailCount === 0 : null;
  if (!dry && verifyPassed !== false) {
    if (existed) {
      fs.mkdirSync(BACKUP_ROOT, { recursive: true });
      const bDir = fs.mkdtempSync(path.join(BACKUP_ROOT, 'mcp-write-' + created + '-'));
      backupPath = path.join(bDir, path.basename(abs));
      fs.copyFileSync(abs, backupPath);
    }
    writeFileAtomic(abs, fullText);
  }
  return { norm, abs, existed, backupPath, verifyReport, verifyPassed, verifyFailCount, verifiedAtIgnoredDraft };
}

// Promote only the exact draft seen under the lock. Preserve user metadata and body.
export function promoteDraft(rel, dry, scope) {
  const { norm, abs } = safeResolveRel(rel);
  const original = fs.readFileSync(abs, 'utf8');
  const { raw, fm, body } = parseCard(original);
  if (fm?.status !== 'draft' || fm.verified_at || !/^status: draft\r?$/m.test(raw)) {
    throw new Error('Review draft metadata before approval');
  }
  const today = localDay();
  let header = raw.replace(/^status: draft(?=\r?$)/m, 'status: approved')
    .replace(/^updated: \d{4}-\d\d-\d\d(?=\r?$)/m, 'updated: ' + today);
  validateScope(scope ?? fm.applies_when ?? '');
  if (scope) header = header.replace(/^applies_when: [^\r\n]*/m, () => 'applies_when: ' + yamlScalar(scope));
  if (scope && parseCard(header + body).fm?.applies_when !== scope) throw new Error('Cannot update draft scope');
  return commitCandidate({ norm, abs, existed: true, fullText: header + body, dry, created: today });
}

export function handleWrite(args) {
  return finishWrite(withVaultLock(() => commitWrite(args)), args.auto_index !== false);
}

export async function finishWrite(result, rebuild = true) {
  const { norm, abs, existed, backupPath, verifyReport, verifyPassed, verifyFailCount, verifiedAtIgnoredDraft } = result;
  let indexOut = null;
  if (rebuild) {
    if (verifyPassed === false) {
      indexOut = { skipped: true, reason: 'memory-verify failed; skipped INDEX.md and cache rebuild' };
    } else {
      const iRes = await runTool('memory-index.mjs', ['--write']);
      indexOut = { exitCode: iRes.exitCode, output: (iRes.stdout + ' ' + iRes.stderr).trim() };
    }
  }

  const out = {
    ok: verifyPassed !== false && !indexOut?.exitCode,
    rel: norm,
    abs,
    committed: verifyPassed !== false,
    overwrote: existed && verifyPassed !== false,
    backupPath,
    verifyPassed,
    verify: verifyReport,
    index: indexOut,
  };
  if (indexOut?.exitCode) out.error = 'Card committed but indexing failed. Retry memory_index rebuild.';
  if (verifiedAtIgnoredDraft) out.note = 'status=draft omits verified_at automatically.';
  if (verifyPassed === false) {
    out.error = `${verifyFailCount} memory-verify FAIL(s); index rebuild skipped. No changes committed. Correct the input and retry.`;
    out.warning = out.error;
  }
  return out;
}
