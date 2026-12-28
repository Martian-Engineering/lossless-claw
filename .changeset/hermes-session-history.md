---
"@martian-engineering/lossless-claw": minor
---

Add an explicit Hermes SQLite session source to the session migration CLI, preserving available conversation/tool history and source provenance with dry-run defaults and append-only replay checks.

Preserve Hermes's NUL-prefixed structured content and complete source text on Node 22 without truncating provenance or weakening replay checks.

Stream Hermes sessions and archival provenance without whole-session strings. Externalize oversized cells losslessly with explicit LCM file references and externalization/truncation counts, preserving existing replay hashes.
