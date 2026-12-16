---
"@martian-engineering/lossless-claw": patch
---

Forward the host's `stopReason` from `runtime.llm.complete` so truncated summaries (`length`) trigger the existing conservative retry and provider errors (`error`) are classified as failures.
