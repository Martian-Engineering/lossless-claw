---
"@martian-engineering/lossless-claw": patch
---

Speed up doctor checks for a single conversation. Context Explorer health checks, repair previews and `/lcm` doctor commands now count child summaries only for the summaries they match, instead of scanning every summary link in the database on the Gateway thread.
