---
"@martian-engineering/lossless-claw": patch
---

Avoid scheduling compaction when only live input exceeds the budget and the conversation has no stored context to compact. Existing maintenance requests are preserved.
