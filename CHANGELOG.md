# Changelog

All notable changes to AnchorDex are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [v1.2.0] - 2026-12-18

### Added

- Capture a fact with `memory_remember` or `anchordex remember`. Preview, save a draft, compare similar cards and approve confirmed rules under the local vault lock.
- Read by path or query with `memory_read` and `anchordex read`. Choose metadata, conclusion, details or full Markdown and optionally cap body characters.
- Scope recall to an explicit project ID. Explain search decisions, recognize common Chinese follow-up questions and check named runtime versions.
- Reuse a bounded parsed search cache in long-running MCP sessions while checking the on-disk cache contents and every card on each request.
- Exercise concurrent capture, project conflicts, draft approval, multilingual queries and compact reads in CLI, MCP, Hook and offline package tests.

### Upgrade

Reinstall for the same client and restart it to register the eighth MCP tool. For manual deployments select the vault and rebuild the search cache with `node scripts/cli.mjs index --write`. Existing cards remain global. Reading by path still defaults to the original Markdown.

## [v1.1.0] - 2026-12-18

### Changes

- Validate MCP candidates and corrections before committing. Preserve existing cards on failure, distinguish committed writes from pending index rebuilds, and serialize cooperating local writers.
- Check both ends of line ranges, absolute workspace paths, card counts and supersession chains. Preserve draft status and surface the latest correction.
- Restrict automatic recall to approved cards. Improve short Chinese exclusions and numeric identifiers, preserve code casing and generate snippets only for the requested results.
- Track concurrent hook edits independently, parse Git paths including nested vaults and Chinese names, batch verification and retain events after a failed rebuild.
- Reject unknown installer flags, support correction previews with `--dry-run`, retain configured vaults, preserve quoted TOML sections and uninstall only unchanged managed files.
- Drain large JSON responses before exit, isolate tests from existing hook state and include the ignore template in the npm archive.

### Upgrade

Reinstall using the same target and restart clients. For standalone deployments rebuild the cache with `node scripts/cli.mjs index --write` after selecting the vault. Keep vault and installation directories separate. See the README for recovery guidance.

## [v1.0.0] - 2026-12-01

First General Availability (GA) release of **AnchorDex**, consolidating the `v1.0.0-beta.2` security hardening with MCP `2025-11-25` protocol negotiation, official Tool Annotations, writer-preferring RWLock concurrency, in-process search acceleration, and native cross-client Hooks support.

### Added & Changed

- **MCP Protocol & Tool Annotations (`memory-mcp-server.mjs`)**:
  - Extended `initialize` `protocolVersion` negotiation to `['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']`, defaulting unknown versions to `'2025-06-18'` while keeping `'2024-11-05'` compatibility and `-32600` batch rejection.
  - Added MCP Tool Annotations (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all 7 tools (`memory_search`, `memory_read`, `memory_verify`, `memory_harvest` marked `readOnlyHint: true`; `memory_index`, `memory_write`, `memory_correct` marked `readOnlyHint: false`).
- **Writer-Preferring RWLock & In-Process Read Acceleration**:
  - Upgraded MCP dispatch to a zero-dependency writer-preferring RWLock (`withReadLock` / `withWriteLock`), preventing read queries from observing intermediate multi-file write states while allowing concurrent read execution and non-blocking metadata responses.
  - Wired `handleSearch()` to invoke `searchMemory()` in-process (matching CLI output without Node subprocess cold-start overhead) while preserving subprocess isolation for `memory_verify`, `memory_harvest`, `memory_correct`, and `memory_index --write`.
- **Cross-Client Lifecycle Hooks & TOML Compliance (`install.mjs`, `hook-*.mjs`)**:
  - Added native Claude Code hook registration (`SessionStart`, `UserPromptSubmit`, `PostToolUse` with `Write|Edit|MultiEdit`, `Stop`) in `~/.claude/settings.json` with idempotent updates, backup retention, and clean `--uninstall` rollback preserving user-defined hooks (plus `--no-hooks` / `--with-hooks` flags).
  - Updated all 4 hook scripts (`hook-session-start.mjs`, `hook-pre-invocation.mjs`, `hook-post-tool.mjs`, `hook-stop.mjs`) to handle both Antigravity (`conversationId`, `lastUserInput`, `toolCall`, `injectSteps`, `decision: 'continue'`) and Claude Code (`session_id`, `prompt`, `tool_input`, `stop_hook_active`, `hookSpecificOutput`, `decision: 'block'`) payloads.
  - Added `U+007F` (`\u007f`) DEL escaping in `tomlString()`, updated `--status` to display per-client hook capabilities, and documented the client compatibility matrix in `README.md` and `README.zh-CN.md`.
- **Testing**:
  - Added GA regression tests in `tests/test-suite.mjs` covering MCP `2025-11-25` negotiation, Tool Annotations, RWLock read/write barrier consistency, in-process search parity, Claude Code hook payloads & `settings.json` rollback, and `tomlString` DEL escaping.

## [v1.0.0-beta.2] - 2026-12-01

Security hardening, protocol & parser resilience, read/write concurrency separation, and regression test coverage across all scripts and hooks.

### Security & Hardening

- **Path Sandbox & Symlink Defense (`memory-lib.mjs`, `memory-search.mjs`, `install.mjs`, hooks)**:
  - Rewrote `realpathNearest()` and `safeResolveRel()` to detect symlinks with `fs.lstatSync()` at every component inside the vault, reject dangling symlinks and external symlink escapes, return canonical resolved paths to close TOCTOU windows, handle filesystem roots (`/` and `C:\`) without double separators, and normalize path comparisons consistently on Windows and macOS (`darwin`).
  - Updated `walk()`, `collectVaultDirs()`, `copyDirSync()`, `initVaultSkeleton()`, and `memory-harvest.mjs` `collectFiles()` to skip symlinks and `.state` directories.
  - Routed `auditCard()` `superseded_by` target checks and `memory-search.mjs` `tryLoadCache()` path/dir validations through `safeResolveRel()` so external paths are never probed.
  - Validated `hook-post-tool.mjs`, `hook-stop.mjs`, and `hook-session-start.mjs` relative paths via `safeResolveRel()` and upgraded hook state/BOM writes to `writeFileAtomic()`.
  - Validated `oldFm?.created` in MCP `memory_write` and `--date` in `memory-correct.mjs` against `/^\d{4}-\d{2}-\d{2}$/` before constructing backup directory paths.
- **Prototype Pollution & Property Collision Guards**:
  - Updated `parseCard()` to return `Object.create(null)` objects, reject `__proto__` / `constructor` / `prototype` frontmatter keys, and parse empty frontmatter (`---\n---`).
  - Switched MCP tool dispatch (`TOOL_HANDLERS`), `tagFreq` (`memory-search.mjs`, `memory-index.mjs`), `errTexts` (`memory-harvest.mjs`), `memory-verify.mjs` dedup maps, and `memory-audit.mjs` `codes` to `Object.create(null)` + `Object.hasOwn()` checks (`"toString"` / `"constructor"` return `-32601 Unknown tool`).
- **TOML Escaping & Parser Resilience (`install.mjs`)**:
  - Switched `installCodex()` to `tomlString()` (`JSON.stringify`) for safe escaping of backslashes, quotes, and control characters; updated `inspectCodexMcp()` to parse escaped strings cleanly.
  - Replaced regex-based Codex block splitting with `scanTomlLines()`, tracking comments (`#`), multiline strings (`"""`/`'''`), and bracket depth so nested/multiline arrays like `["/path"]` are never misread as section headers.
  - Hardened `installAntigravity()` hook command quoting, `--key=value` parsing in `argOf()`, `normCmp()` root checks in `removeDirSafe()`, and corrupted JSON error reporting in `readJsonSafe()`.

### Protocol, Performance & Search Quality

- **MCP Server Robustness (`memory-mcp-server.mjs`)**:
  - Eliminated `NaN` penetration in `memory_index` (`max_chars`), `memory_harvest` (`days`/`limit`), and `memory_search` (`limit`) via `parseIntParam()`.
  - Added 16 MiB stdin line buffer limit, `process.stdin` error handling, JSON-RPC 2.0 batch rejection (`-32600`), and `-32602 Invalid params` on `resources/read` path traversal.
  - Separated read-only concurrent dispatch (`ping`, `memory_index` read, `memory_search`, `memory_read`) from serialized write/heavy operations (`memory_write`, `memory_correct`, `memory_verify`, `memory_harvest`, `memory_index` rebuild) to prevent 30s head-of-line blocking.
- **Search Engine & Index (`memory-search.mjs`, `memory-index.mjs`)**:
  - Precomputed `not_when` tokenization during index/scan construction, tracked `synonyms.json` mtime in cache validation, emitted stderr warnings on malformed `synonyms.json`, removed single-letter English noise tokens, and expanded CJK matching to Extension A, Hiragana, Katakana, and Hangul.

### Testing

- Added regression tests in `tests/test-suite.mjs` covering dangling/external `.md` symlinks, `.state` exclusion, `auditCard` `superseded_by` traversal, empty & prototype-key frontmatter, MCP `-32601`/`-32600`/`-32602` & `NaN`/backup traversal guards, `constructor`-tag IDF safety, poisoned `cache.json` rejection, and `installCodex` TOML escaping & multiline array splicing.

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
