# Changelog

All notable changes to AnchorDex are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [v1.0.0-beta] - 2026-11-28

Initial public release of **AnchorDex** (`anchordex`), packaged as a zero-dependency Agent Skill, stdio JSON-RPC 2.0 MCP server, lifecycle hook suite, and cross-client installer.

### Features

- **Pull-Based Index & Hash-Isolated Cache**: Generates `00-System/INDEX.md`, `00-System/INDEX-full.md`, and per-vault SHA-1 search caches (`memory-search-cache-<hash>.json`) tracking recursive subdirectory timestamps and per-card `statSync` invalidation for in-place edits.
- **Scoped Retrieval & Abstention-First Recall**: Hybrid EN/CJK BM25+IDF search (`memory-search.mjs`) supports inline and multi-line YAML lists, enforces `applies_when` before `autoRecall` injection, penalizes/suppresses explicit `not_when` boundary matches, and separates strict aliases (`strict`), unidirectional weak associations (`weak`), and cross-domain generic terms (`generic`).
- **Anchor & Write Verification Gates**: `memory-verify.mjs` validates file paths, `file:line` references, counts, and `superseded_by` links before indexing. Failing MCP writes return `isError: true` and skip index updates; `memory_write` omits `verified_at` unless verified evidence is provided (`status: draft` omits it automatically). Both CLI tools and MCP enforce root-scoped relative paths (`safeResolveRel`).
- **Immutable Revisions & Bi-Temporal Lifecycle**: `memory_correct` prepends dated correction blocks above preserved original text. Supports `approved`, `draft`, `pending`, `archived`, `superseded`, and `reverted`.
- **Direct-Edit Lifecycle Hooks**: `SessionStart`, `PreInvocation`, `PostToolUse`, and `Stop` strip residual UTF-8 BOMs, track touched files and `[git-delta]` changes across Git and non-Git vaults, and rebuild indexes only at `0 FAIL`.
- **Multi-Client Installer, Uninstaller & Diagnostics (`install.mjs`)**: Supports **Antigravity**, **Claude Code** (`~/.claude.json`), **Codex CLI** (`~/.codex/config.toml`), **Cursor** (`~/.cursor/mcp.json`), **DSH**, standalone `--target skill`, auto-detection (`--target auto`), clean removal (`--uninstall`), read-only inspection (`--status`), `plugin-config.json` vault alignment, bounded backup retention, and `writeFileAtomic` atomic file updates.
- **Multi-Client Session Harvester (`memory-harvest.mjs`)**: Scans Claude Code, Codex CLI, Antigravity (`transcript_full.jsonl` / `transcript.jsonl` including `PLANNER_RESPONSE` and `GENERIC` tool failures), and optional DSH session transcripts for user corrections and repeated tool errors.
- **Cross-Platform CI & Tooling**: GitHub Actions matrix covering Ubuntu, Windows, and macOS across Node.js `20` and `22`, paired with `npm run check`, `npm test`, and `npm run test:eval`.
