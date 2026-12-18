---
kind: system
title: Memory Vault Card Format & Discipline
tags: [memory-vault, format, frontmatter, applies_when, verification]
status: approved
created: 2026-11-28
updated: 2026-12-18
applies_when: Writing, verifying, correcting, archiving, or superseding cards in the Memory Vault
---

# Memory Vault Card Format & Discipline

## 1. Required YAML Frontmatter

Cards without YAML frontmatter remain visible for manual search and repair. Automatic recall requires approved status and a concrete applies_when.

```yaml
---
kind: mistake            # env | mistake | tool | project | knowledge | relation | prompt | note | system
title: Short descriptive title
tags: [keyword1, keyword2]
status: approved         # approved | draft | pending | archived | superseded | reverted
created: 2026-11-28
updated: 2026-11-28
applies_when: Concrete condition specifying when this card applies
not_when: Optional boundary where this card does not apply
project_id: demo/web     # Optional: omit for global cards, use the same ID for search and read
verified_at: 2026-11-28  # Optional: ONLY set after real verification; omit for draft/deduced cards
evidence: Reproducible command or file anchor
---
```

## 2. Directory Layout

- `00-System/`: Index (`INDEX.md`, `INDEX-full.md`), format spec, optional `routes.json` & `synonyms.json`
- `02-Projects/`: Project architecture, build/deploy runbooks, rollback procedures
- `03-Knowledge/`: Deep mechanisms and domain knowledge
- `07-Tools/`: Tooling flags, CLI wrappers, and integration notes
- `08-Mistakes/`: Pitfalls (`Symptom -> Root Cause -> Diagnostic -> Fix`)
- `10-Env/`: Local machine/OS/environment facts
- `20-Relation/`: Collaboration style & explicit constraints

## 3. Quality & Verification Rules

1. **Write threshold**: Record recurring issues (`>= 2` occurrences) or verified environment facts. Do not store unverified guesses or TODO lists. Single-session first observations must state their sample size (`n=1`) and should not be promoted to permanent global rules.
2. **Honest `verified_at`**: Never backdate or auto-fill `verified_at`. `draft` cards must omit `verified_at`.
3. **Two verification gates**:
   - **Anchors**: File paths, line numbers, card counts, and `superseded_by` links must pass `memory-verify.mjs` (`0 FAIL`).
   - **Causality**: Causal explanations require a reproducible command/output; otherwise mark `deduced, unverified (<date>)`.
4. **Immutable corrections**: Use `memory-correct.mjs` (or MCP `memory_correct`) to prepend a dated correction block without deleting original text, or `--supersede <new-card>` to retire obsolete cards.
5. **UTF-8 Encoding**: `.md`, `.json`, `.mjs`, `.toml` must NOT have UTF-8 BOM; `.ps1` scripts on Windows PowerShell 5.1 must include UTF-8 BOM.
6. **Custom Routes & Synonyms**: Never hand-edit `00-System/INDEX.md`. Add custom scene routes in `00-System/routes.json` and custom aliases in `00-System/synonyms.json`, then rebuild with `memory-index.mjs --write`.
