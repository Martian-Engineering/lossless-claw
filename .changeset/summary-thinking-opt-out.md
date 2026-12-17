---
"@martian-engineering/lossless-claw": patch
---

Send an explicit `off` reasoning effort when `enableSummaryThinking` is `false`, so opting out actually disables summary thinking instead of falling back to the provider default. Ollama still receives no effort.
