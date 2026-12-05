---
"@martian-engineering/lossless-claw": patch
---

Keep timed-out delegated expansion sessions alive until their exact child run reaches a terminal state. The cleanup reserve now waits for settlement and defers session deletion when the child remains active, preventing timeout cleanup from aborting the agent harness before trajectory flush.
