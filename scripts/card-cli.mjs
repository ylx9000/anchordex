// CLI adapters share the same reader and writer as the MCP tools.
import { parseArgs } from 'node:util';
import { handleRead } from './memory-read.mjs';
import { remember } from './memory-remember.mjs';

const [command, ...args] = process.argv.slice(2);
const writing = command === 'remember';
const string = { type: 'string' };
const flag = { type: 'boolean' };
const usage = writing
  ? 'remember "<text>" [--project ID] [--kind KIND] [--title TITLE] [--tag TAG] [--applies-when CONDITION] [--not-when CONDITION] [--approve] [--dry-run] [--allow-similar] [--json]'
  : 'read <card.md> | read --query "<query>" [--project ID] [--level 0..3] [--max-chars N] [--json]';

function printResult(out) {
  if (writing) {
    console.log(`MEMORY_${out.action.toUpperCase()}: ${out.rel || out.card.rel} [${out.status || out.card.status}]`);
    console.log(`  ${out.card.title} (${out.card.kind})`);
    console.log('  applies_when: ' + out.card.applies_when);
    if (out.card.not_when) console.log('  not_when: ' + out.card.not_when);
    if (out.action === 'preview') console.log('  tags: ' + out.card.tags.join(', '));
    if (out.error) console.error(out.error, out.verify?.fail || []);
  } else if (out.action) {
    console.log(`Query: ${out.query} (${out.action})`);
  } else {
    if (out.notice) console.error(out.notice);
    if (out.level !== 3 || out.content === undefined) {
      console.log(`- [${'★'.repeat(out.meta?.tier || 0)}] ${out.rel} — ${out.meta?.title || ''} [${out.meta?.status || 'unknown'}]`);
      for (const k of ['project', 'applies_when', 'not_when', 'verified_at', 'evidence']) {
        if (out.meta?.[k]) console.log(`  ${k}: ${out.meta[k]}`);
      }
    }
    if (out.content) process.stdout.write(out.content + (out.content.endsWith('\n') ? '' : '\n'));
    if (out.truncated) console.error('Truncated. Read the full card with --level 3.');
  }
  for (const c of out.candidates || []) {
    console.log(`- [${c.reason}] ${c.rel} — ${c.title || ''} [${c.status || 'unknown'}]`);
    if (c.applies_when) console.log('  applies_when: ' + c.applies_when);
    if (c.not_when) console.log('  not_when: ' + c.not_when);
    if (c.current) console.log('  ' + c.current);
  }
}

async function main() {
  const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: {
    project: string, json: flag, help: flag,
    ...(writing ? {
      kind: string, title: string, tag: { ...string, multiple: true }, 'applies-when': string,
      'not-when': string, approve: flag, 'dry-run': flag, 'allow-similar': flag,
    } : { query: string, level: string, 'max-chars': string }),
  } });
  if (v.help) return console.log('Usage: anchordex ' + usage);
  if (positionals.length + Number(v.query !== undefined) !== 1) throw new Error('Usage: anchordex ' + usage);
  const out = writing ? await remember({
    text: positionals[0], project: v.project, kind: v.kind, title: v.title, tags: v.tag,
    applies_when: v['applies-when'], not_when: v['not-when'], approve: v.approve,
    dry_run: v['dry-run'], allow_similar: v['allow-similar'],
  }) : handleRead({
    rel: positionals[0], query: v.query, project: v.project,
    level: v.level === undefined ? undefined : Number(v.level),
    max_chars: v['max-chars'] === undefined ? undefined : Number(v['max-chars']),
  });
  if (v.json) console.log(JSON.stringify(out, null, 2));
  else printResult(out);
  if (out.ok === false) process.exitCode = 1;
}

main().catch(err => {
  if (args.includes('--json')) console.log(JSON.stringify({ ok: false, error: err.message }));
  else console.error('[anchordex] ' + err.message);
  process.exitCode = 2;
});
