---
name: memory-vault
description: Pull-based, self-verifying Markdown Memory Vault shared across Antigravity, Claude Code, Codex, Cursor, DSH, and any Agent Skills framework. Keeps permanent system prompts lean by recalling scoped cards only on demand—using applies_when/not_when conditions, file/line anchor verification, immutable corrections, and session harvesting across a shared local vault (~/.memory-vault).
---

# AnchorDex (Memory Vault)

Pull-based, self-verifying long-term memory stored as plain Markdown cards in your local vault (`$MEMORY_VAULT_DIR`, defaulting to `~/.memory-vault`). Instead of stuffing every rule and past lesson into always-on `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` context, agents query and verify scoped cards on demand—shared cleanly across **Antigravity**, **Claude Code**, **Codex CLI**, **Cursor**, and **DSH**.

## Execution Mode

1. **Prefer MCP Tools (when connected)**: Call `memory_index`, `memory_search`, `memory_read`, `memory_write`, `memory_correct`, `memory_verify`, and `memory_harvest` directly (server name `memory-vault` or `memory_vault`). On a fresh vault, calling `memory_index({ action: "read" })` initializes the local skeleton automatically.
2. **CLI Fallback (when MCP is unavailable)**:
   - Never assume the user's current working directory (`cwd`) contains `./scripts/`.
   - Resolve `SCRIPT_DIR` relative to the directory containing this `SKILL.md` (`SKILL_DIR`):
     - Standard Skill layout (Claude Code / Codex / Cursor / DSH / standalone): `<SKILL_DIR>/scripts`
     - Antigravity plugin layout (`.../plugins/memory-vault/skills/memory-vault/SKILL.md`): `<SKILL_DIR>/../../scripts`
   - Initialize an empty vault on first use:
     ```bash
     node "<SCRIPT_DIR>/memory-index.mjs" --init --write
     ```

## Core Mechanisms

1. **Pull on demand instead of prompt bloat**: Search before unfamiliar tasks (`memory_search` or `memory_index`), check `applies_when` / `not_when` / `status`, and re-verify cited paths or line numbers on disk before acting.
2. **Scoped cards & honest verification**: Every card requires YAML frontmatter + `applies_when` (see [references/card-format.md](./references/card-format.md)). Never invent `verified_at` (`status: draft` omits it); unproven causal explanations must be labeled `deduced, unverified (<date>)`.
3. **Anchor & write gates**: Run `memory_verify` (`memory-verify.mjs`) on cards with paths, `file:line`, counts, or `superseded_by` links until `0 FAIL`. Failed candidate verification preserves the original file. If MCP reports `committed: true` with an index error, retry the index rebuild alone. Only approved cards can trigger automatic recall.
4. **Immutable corrections & lifecycle**: Never erase wrong claims—prepend dated blocks via `memory_correct`, retire obsolete cards via `--supersede <new-card>`, and freeze finished projects via `status: archived` (searchable, exempt from 30-day staleness warnings).
5. **Derived index & clean encoding**: Never hand-edit `00-System/INDEX.md` routes—configure `00-System/routes.json` and rebuild via `memory_index`. Write `.md`/`.json`/`.mjs` as UTF-8 without BOM (`.ps1` on Windows PowerShell 5.1 requires UTF-8 BOM).

## Folder & `kind` Quick Map

| Directory | `kind` | Scope |
|---|---|---|
| `08-Mistakes/` | `mistake` | Recurring bugs (`Symptom -> Root Cause -> Fix`) |
| `10-Env/` | `env` | Local OS, shell, runtime, hardware facts |
| `07-Tools/` | `tool` | CLI flags, SDK quirks, wrappers |
| `02-Projects/` | `project` | Architecture, deploy runbooks, rollbacks |
| `03-Knowledge/` | `knowledge` | Internals and domain mechanics |
| `20-Relation/` | `relation` | User workflow preferences & contracts |

## MCP & CLI Reference

| MCP Tool | CLI Equivalent (`<SCRIPT_DIR>/...`) | Purpose |
|---|---|---|
| `memory_index` | `memory-index.mjs [--init] --write` | Auto-init vault, read `INDEX.md`, rebuild index & hash-isolated cache |
| `memory_search` | `memory-search.mjs "<query>" [--json] [--limit N]` | Hybrid EN/CJK field-weighted IDF search with strict/weak taxonomy |
| `memory_read` | Read `<VAULT>/<rel>` directly | Read card + credibility tier & supersession notice |
| `memory_write` | Write UTF-8 no-BOM `.md` + `memory-verify.mjs <rel>` + `memory-index.mjs --write` | Atomic card write (`writeFileAtomic`) + anchor gate |
| `memory_correct` | `memory-correct.mjs <rel> --claim "..." --actual "..." [--verify] [--supersede <new>] --rebuild` | Prepend immutable dated correction or supersede |
| `memory_verify` | `memory-verify.mjs [<rel> \| --all] [--strict]` | Verify file paths, `file:line`, counts, and `superseded_by` |
| `memory_harvest` | `memory-harvest.mjs --days 3 --client all [--json]` | Mine recent Claude, Codex, Antigravity, and DSH sessions |
