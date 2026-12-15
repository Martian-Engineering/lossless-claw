---
"@martian-engineering/lossless-claw": patch
---

Fix durable turn commits that failed with `Maximum call stack size exceeded` on every retry when a message held deeply nested JSON, such as a tool result nested a few thousand levels deep. The idempotency receipt hash is now computed without recursion and produces the same hash as before, so existing receipts still match on replay. Cyclic plain-data payloads now fail with a clear error instead of a stack overflow.
