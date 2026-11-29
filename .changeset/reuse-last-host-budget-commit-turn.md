---
"@martian-engineering/lossless-claw": patch
---

Reuse the conversation's latest host-supplied prompt budget (such as the last `assemble()` budget) for `commitTurn`, `afterTurn`, and deferred maintenance when the host omits one, instead of falling back to the hardcoded 128,000-token budget. Current host budgets still win, and `maxAssemblyTokenBudget` remains a ceiling.
