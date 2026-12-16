---
"@martian-engineering/lossless-claw": patch
---

Let forced overflow recovery run when the newest current-turn entry is the empty provider error from the failed request. Ingestion never stores that entry, so recovery previously refused with `overflow transcript has incomplete current-turn coverage` (`visible = anchored + 1`) until the next user turn. Recovery now exempts only entries that ingestion declines by payload alone. Every other current-turn entry must still be stored under its own transcript id, and stored rows must follow visible order.
