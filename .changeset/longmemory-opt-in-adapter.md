---
"@martian-engineering/lossless-claw": patch
---

Add an opt-in LongMemory adapter (`src/longmemory-adapter.ts`).

`longmemory` is already listed under `optionalDependencies` and is now importable lazily: nothing loads, and no default behaviour changes, unless a caller explicitly calls `connectLongMemory()`.

- Uses only the verified `longmemory@2.1.6` surface: `createMemory`, `ingest`, `recall` and `close`.
- Keeps tenant and user scoped per client, defaults to the in-memory store, and supports persistence via `dbPath` (`store: "sqlite"`).
- Bounds every call with a configurable timeout (`timeoutMs`, default 15000) and raises typed errors for a missing package, bad configuration and timeouts.

Setup: requires Node.js >= 20 and `npm install longmemory`. Nothing is installed or started automatically, and the integration stays off unless enabled by the caller.
