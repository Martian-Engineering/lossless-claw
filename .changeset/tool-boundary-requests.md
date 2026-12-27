---
"@martian-engineering/lossless-claw": minor
---

Add opt-in proactiveMidTurnCompaction for hosts that support compaction requests at settled tool boundaries. On OpenClaw 2026.12.12+, retries can reuse saved summaries of completed tool results without changing the transcript. The option is off by default.
