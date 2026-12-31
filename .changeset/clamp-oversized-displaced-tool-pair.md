---
"@martian-engineering/lossless-claw": patch
---

Keep bounded live fallbacks and the serialized clamp within budget when the trim boundary lands on the result of an oversized tool call. Pair recovery re-added the call that the trim had just excluded, so every later turn overflowed the same way. The exchange is now left out of the prompt as a whole once a later user turn shows it is historical. Exchanges that may still be in flight stay intact, and stored history is unchanged.
