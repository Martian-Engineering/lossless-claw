---
"@martian-engineering/lossless-claw": patch
---

Show the covered time span on `lcm_grep` summary hits instead of a single timestamp. Summary search results now carry `earliestAt` and `latestAt`, the text output renders `start to end` (or one time when they are equal), and a summary with no recorded span is labeled `written` with its write time. `details.summaries` includes the two new fields. Sort order and `since` / `before` filtering are unchanged.
