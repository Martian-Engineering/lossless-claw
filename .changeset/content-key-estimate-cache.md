---
"@martian-engineering/lossless-claw": patch
---

Fix `estimateSerializedMessageTokens()` cache misses when the host rebuilds message arrays with value-identical objects between assemble passes. The per-message memoization cache is now keyed by a bounded structural fingerprint of the rendered provider-visible message (and measured completion occupancy) instead of object identity, so rebuilt messages reuse their estimate while changed content is re-measured. The cache is bounded at 8,000 entries with LRU eviction, and long strings are interned within a bounded table so fingerprints do not copy or pin unbounded payload text.
