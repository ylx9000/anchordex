# Memory Vault Rules

- **Single Vault**: Store curated Markdown cards in `~/.memory-vault/` (or `$MEMORY_VAULT_DIR`); never create duplicate parallel memory stores.
- **Search & Verify Before Citing**: Run `memory_search` alongside docs/web search on unfamiliar issues. Check `applies_when`, `not_when`, and `status`, and re-verify paths/line numbers before relying on them.
- **Write Gate**: Every new/modified card must have YAML frontmatter and a concrete `applies_when`. Only pass `verified_at` after real verification (`draft` / deduced cards must omit it). Causal claims require a minimal reproducible command/output or an explicit `deduced, unverified (<date>)` marker.
- **Fix Anchor Failures Immediately**: A rejected candidate leaves the original untouched. Correct the input before retrying. If the card was committed but indexing failed, retry only the index rebuild.
- **Immutable Corrections**: Never erase outdated assertions—use `memory_correct` (or `--supersede <new-card>`) to preserve history. Never hand-edit `00-System/INDEX.md` routes (use `00-System/routes.json` + `memory-index.mjs --write`).
