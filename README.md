<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
  <img src="assets/logo-light.svg" width="128" alt="AnchorDex logo">
</picture>

# AnchorDex

**Pull-based, self-verifying Markdown Memory Vault for AI coding agents**
*(Agent Skill + stdio MCP Server + Lifecycle Hooks · Zero external npm dependencies)*

[简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

![release](https://img.shields.io/github/v/tag/ylx9000/anchordex?label=release&style=flat-square)
![CI](https://img.shields.io/github/actions/workflow/status/ylx9000/anchordex/ci.yml?branch=main&label=CI&style=flat-square)
![node](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white)
![dependencies](https://img.shields.io/badge/dependencies-0-blue?style=flat-square)
![license](https://img.shields.io/badge/license-MIT-lightgrey?style=flat-square)
![stars](https://img.shields.io/github/stars/ylx9000/anchordex?style=social)

</div>

AnchorDex keeps permanent system prompts (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) lean by storing durable engineering knowledge as scoped Markdown cards in `~/.memory-vault`. Agents retrieve only cards matching the active task, verify referenced file paths and `file:line` anchors against disk before indexing, preserve immutable correction history, and share one local knowledge store across **Antigravity**, **Claude Code**, **Codex CLI**, **Cursor**, and **DSH**.

> [!NOTE]
> 100% local plain Markdown inside `~/.memory-vault` (or `$MEMORY_VAULT_DIR`) — no vector database, no cloud sync, no external npm packages.

## Quick Start

Requires **Node.js >= 20** (no `npm install` needed; **Node.js >= 22.15.0** is optional for `.zst`/`.zstd` log decompression in `memory_harvest`).

**Option A — Auto-detect & install Skill + MCP + Hooks (recommended):**

```bash
git clone https://github.com/ylx9000/anchordex.git
cd anchordex
node scripts/install.mjs --target auto   # installs only for clients already on your machine
node scripts/install.mjs --status        # verify vault alignment across clients
```

**Option B — Agent Skills CLI (`npx skills`) or npm CLI (`npx anchordex`):**

```bash
npx skills add ylx9000/anchordex         # standalone Agent Skill + CLI scripts
npx -y anchordex install --target auto   # full installer via npm once published
npx -y anchordex mcp                     # direct stdio MCP server entrypoint
```

**Try it — capture a project rule & read it back by topic:**

```bash
node scripts/cli.mjs remember "Use pnpm to install dependencies." --project demo/web --dry-run
node scripts/cli.mjs remember "Use pnpm to install dependencies." --project demo/web --approve
node scripts/cli.mjs read --query "Which package manager does this project use?" --project demo/web
```

`--dry-run` previews the card. Omit `--approve` to save a searchable draft excluded from auto-recall. Replace `demo/web` with the same project ID on reads and writes. To approve a global card, specify its scope with `--applies-when`.

## Why AnchorDex?

| Pain point with flat prompt memory | How AnchorDex solves it |
| --- | --- |
| `CLAUDE.md` / `AGENTS.md` grows every week and wastes context on unrelated tasks | `00-System/INDEX.md` + `PreInvocation` hook injects only `0–3` matching cards and stays silent (`{}`) on unrelated prompts |
| Agents write stale paths, wrong line numbers, or unverified guesses into memory | `memory-verify.mjs` checks files, `file:line` anchors, and `superseded_by` links on disk; failing writes return `isError: true` and block index updates |
| Fixing a wrong note overwrites context or breaks knowledge shared across tools | `memory_correct` prepends dated `CORRECTION` blocks above preserved history; one `~/.memory-vault` serves 5 clients via `writeFileAtomic()` |

### What a Scoped Memory Card Looks Like

```markdown
---
kind: mistake
title: PowerShell 5.1 misreads UTF-8 .ps1 scripts without BOM
tags: [powershell, ps1, encoding, bom, utf8]
status: approved
created: 2026-11-28
updated: 2026-11-28
applies_when: Running .ps1 scripts containing non-ASCII characters in Windows PowerShell 5.1
not_when: Running pure ASCII scripts or PowerShell 7+ (pwsh) only
---

# Symptom
A valid `.ps1` file fails in `powershell.exe` 5.1 with syntax errors or silently corrupts non-ASCII strings.
```

Because `applies_when` and `not_when` are explicit, AnchorDex retrieves this card when you debug PowerShell 5.1 encoding—and **abstains** when you are working in `pwsh` or unrelated Python/Node code.

## Supported Frameworks

| Client | Install Path (`install.mjs`) | Supported Layers | MCP & Hooks Registration | Vault Alignment |
| --- | --- | --- | --- | --- |
| **Antigravity** | `~/.gemini/config/plugins/memory-vault` | Skill + MCP + 4 Hooks | `mcp_config.json` + plugin `hooks.json` (`SessionStart`, `PreInvocation`, `PostToolUse`, `Stop`) | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Claude Code** | `~/.claude/skills/memory-vault` | Skill + MCP + 4 Hooks | `~/.claude.json` (`mcpServers.memory_vault`) + `~/.claude/settings.json` (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`) | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Codex CLI** | `~/.codex/skills/memory-vault` | Skill + MCP | `~/.codex/config.toml` (`[mcp_servers.memory_vault]`) | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Cursor** | `~/.cursor/skills/memory-vault` | Skill + MCP | `~/.cursor/mcp.json` (`mcpServers.memory_vault`) | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **DSH** | `~/.dsh/skills/memory-vault` | Skill + CLI | Native Skill / CLI tools | `plugin-config.json` |

> [!NOTE]
> Antigravity discovers plugin-scoped `hooks.json` directly under `~/.gemini/config/plugins/memory-vault/hooks.json`. Codex CLI, Cursor, and DSH do not auto-register lifecycle hooks via `install.mjs`; pass `--no-hooks` to skip modifying `~/.claude/settings.json` or plugin `hooks.json`.

## Architecture

```text
User Prompt  ─▶ PreInvocation Hook (autoRecall gate + cache) ─▶ Injects 0–3 scoped cards, or abstains
Agent Turn   ─▶ MCP Server (stdio JSON-RPC 2.0) or CLI fallback resolved from SKILL_DIR
Direct Edit  ─▶ PostToolUse Hook (strip UTF-8 BOM + stage touched path)
Turn End     ─▶ Stop Hook (checks PostToolUse + [git-delta]; rebuilds index & commits baseline on 0 FAIL)
Shared Store ─▶ ~/.memory-vault/ (atomic rename via writeFileAtomic + per-vault SHA-1 cache)
```

### Upgrading from 1.0 / 1.1

1. Back up the vault and client settings. Run the installer again with the same target. It retains the existing vault location. If clients use different locations, specify `--vault` explicitly. Keep vaults and installation directories separate.
2. Restart the clients. Installation rebuilds the new cache. For manual deployments set `MEMORY_VAULT_DIR` and run `node scripts/cli.mjs index --write`. Existing cards require no conversion. Manual search includes drafts and archives. Automatic recall requires `approved` status.
3. Uninstall checks file hashes in `.anchordex-files.json` and removes only unchanged managed files. It leaves legacy directories without a manifest and user additions intact.

With verification enabled, MCP rejects failed candidates before changing the original file. If indexing fails with `committed: true`, retry only the index rebuild. Preview corrections with `correct --dry-run`. Review `checks` and `unknown` in verification reports to understand coverage. Zero failures alone cannot establish factual accuracy.

Cooperating local writes, corrections and index rebuilds serialize on `.state/anchordex.lock` inside the vault. Lock acquisition times out after ten seconds. If a crash leaves a lock, check its recorded PID and confirm all writers have stopped before clearing it. External editors and cross-machine synchronization operate independently.

<details>
<summary>Core Mechanisms (Index, Abstention, Anchor Guards, Bi-Temporal History)</summary>

### 1. Compact Index & On-Demand Retrieval

- **`00-System/INDEX.md`**: Maintains a concise routing table and recent-card summary so agents inspect available topics without pre-loading full notes into every conversation.
- **`00-System/INDEX-full.md` & Hash-Isolated Cache**: Generates a full metadata catalog alongside a single-file JSON cache (`~/.cache/memory-vault/memory-search-cache-<vault-hash>.json`), checking per-card `lstatSync` metadata so direct file edits invalidate stale cache entries automatically.
- **Layered Reads (`memory_read`)**: `rel` defaults to the full Markdown card. With `query`, a single eligible top match returns a summary. Ambiguous matches and missing version details return candidates with their applicability conditions.

| `level` | Content | CLI Example |
| --- | --- | --- |
| `0` | Title, status, credibility tier & replacement notice | `read <rel> --level 0` |
| `1` | Latest correction or first paragraph of the answer, up to 360 characters by default | `read --query "PowerShell 5.1 ps1 BOM encoding"` |
| `2` | Solution, scope & evidence, up to 1,200 body characters by default | `read <rel> --level 2` |
| `3` | Full Markdown, including YAML & correction history | `read <rel>` |

`--max-chars` caps body characters. Levels `1` and `2` show only the latest correction on corrected cards. Compact reads of retired cards return metadata and a notice.

### 2. Applicability Boundaries & Abstention

- **Project Scoping (`project_id`)**: `remember`, `search` and `read` accept `--project` (MCP `project`, Hooks `MEMORY_VAULT_PROJECT`). Search includes global cards and cards matching the specified project. Omitting the ID limits results to global cards. This filter leaves local files and the full vault catalog accessible.
- **Recall Decisions (`search --explain`)**: Inspect `auto`, `review` or `excluded` and the reason for each match. For the PowerShell 5.1 example, a missing version yields `version_needed` and an explicit PowerShell 7 query excludes the card.
- **Explicit Scoping (`applies_when` / `not_when`)**: Every active card declares concrete trigger conditions in YAML frontmatter. Cards missing required boundaries are excluded from active auto-recall.
- **Layered Hybrid Search (`memory-search.mjs`)**: Scores EN/CJK queries with field-weighted IDF while separating strict synonym groups (`strict`), unidirectional weak associations (`weak`), and cross-domain generic terms (`generic`).
- **Abstention-First `PreInvocation` Hook**: Injects `0–3` relevant cards when specificity thresholds are met, and returns `{}` silently on unrelated prompts to keep context clean.

### 3. Anchor Verification & Write Guards

- **One-Sentence Capture (`memory_remember`)**: Derives a category, title, tags and relative path from `text`. Matching active text and scope return `duplicate`. Similar notes return `review` with existing conclusions. Use `--allow-similar` for distinct rules that should coexist, or `memory_correct` to correct an outdated claim. Repeat the draft with `--approve` and its scope to promote it in place.
- **Disk-Backed Checks (`memory-verify.mjs`)**: Verifies referenced local file paths, `file:line` anchors, numeric counts, and `superseded_by` links against the filesystem.
- **Write Gate**: Writes or corrections with failing anchors return `isError: true` from MCP and skip updating `INDEX.md` and the search cache until resolved.
- **Direct-Edit Guards**: `PostToolUse` strips UTF-8 BOMs and stages modified paths without premature indexing; `Stop` validates staged writes and `[git-delta]` direct edits across both Git and non-Git vaults before rebuilding indexes.

### 4. Honest Metadata & Immutable History

- **Strict `verified_at` Discipline**: `memory_write` records `verified_at` only when explicitly provided after verification; `status: draft` omits `verified_at` automatically.
- **Non-Destructive Revisions (`memory_correct`)**: Prepends a dated `CORRECTION` block above preserved original text, or retires replaced entries via `--supersede <new-card>` (`status: superseded`).
- **Bi-Temporal States**: Supports `approved`, `draft`, `pending`, `archived` (searchable and exempt from 30-day environment staleness warnings), `superseded`, and `reverted`.

</details>

<details>
<summary>Target-Specific Installer Options & Uninstall</summary>

```bash
node scripts/install.mjs --target antigravity
node scripts/install.mjs --target claude
node scripts/install.mjs --target codex
node scripts/install.mjs --target cursor
node scripts/install.mjs --target dsh
node scripts/install.mjs --target all

# Point all detected clients to a custom shared vault (syncs plugin-config.json)
node scripts/install.mjs --target auto --vault ~/notes/agent-memory

# Standalone Agent Skill only (no MCP config edits)
node scripts/install.mjs --target skill --skill-dir ~/.agents/skills/memory-vault --no-mcp

# Remove AnchorDex skill bundles and MCP registrations (preserves ~/.memory-vault)
node scripts/install.mjs --uninstall --target auto
```

</details>

## Customization & Session Harvesting

- **`00-System/routes.json`** ([routes.json.example](templates/vault/00-System/routes.json.example)): Pin custom task-to-card routes at the top of `INDEX.md`.
- **`00-System/synonyms.json`** ([synonyms.json.example](templates/vault/00-System/synonyms.json.example)): Extend `strict` alias groups, `weak` associations, and `generic` stop-guard terms.
- **`memory_harvest` (`memory-harvest.mjs`)**: Scans recent Claude Code, Codex CLI, Antigravity (`transcript_full.jsonl` / `transcript.jsonl`), and DSH logs for user corrections and repeated tool errors.

## Verification

```bash
npm test            # Isolated E2E suite (MCP, hooks, atomic writes, multi-client install, cold start)
npm run test:eval   # EN/CJK precision, abstention benchmark, and in-place cache invalidation
npm run test:package # Offline package install, CLI capture, scoped reads & MCP startup
npm run check       # UTF-8 no-BOM, LF line endings, version parity, and secret scan
npm run status      # Read-only cross-client Vault status report
```

## License

[MIT](LICENSE) © ylx9000
