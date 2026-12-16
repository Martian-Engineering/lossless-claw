---
"@martian-engineering/lossless-claw": patch
---

Pass the forced compaction target into each sweep so recent-message protection and summary condensation can reach a target smaller than the normal context budget. Original messages remain preserved.
