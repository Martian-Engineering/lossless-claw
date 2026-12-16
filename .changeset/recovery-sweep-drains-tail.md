---
"@martian-engineering/lossless-claw": patch
---

Keep forced recovery sweeps summarizing down to the protected recent tail instead of stopping as soon as stored tokens reach the target, so the retried request keeps the new summaries instead of trimming them to fit tool output.
