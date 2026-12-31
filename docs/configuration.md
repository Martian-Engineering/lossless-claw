# Configuration

Lossless-claw reads plugin configuration from `plugins.entries.lossless-claw.config`.

Lossless-claw requires OpenClaw `2026.9.2` or newer, the first stable release with
native plugin session panels. It also provides the branch-safe visible transcript
projection used during SQLite session bootstrap and context-engine runtime
capability enforcement. Enable **Settings → Labs → Custom plugin UI** for the
[Context explorer](context-explorer.md). If you cannot upgrade, keep your earlier
compatible Lossless release and use `lcm-tui` to inspect context.
Agent runs need a native host that provides the full context-engine lifecycle:
session bootstrap, pre-prompt assembly, after-turn ingestion, maintenance,
compaction, and runtime LLM completion. Native Codex and Pi embedded runs provide
those capabilities. Generic CLI harnesses such as `claude-cli` and `codex-cli`
do not. For generic CLI harnesses on a supported OpenClaw release, either set
`plugins.slots.contextEngine` to `legacy` or explicitly set `hostFallbackMode`
to `capture-only`. Capture-only mode lowers the installation-wide `agent-run`
requirement to bootstrap, after-turn ingestion, and maintenance. Generic CLI
runs can persist transcripts and use recall tools, but they do not receive
Lossless prompt assembly or host-triggered Lossless compaction. Backend-native
compaction remains host-owned. Explicit Lossless compaction requires
`fallbackProviders` because generic CLI hosts do not provide runtime LLM
completion. Fully capable native hosts still advertise and execute the full
lifecycle, and Lossless retains compaction ownership for those runs. Subagent
forks continue to require `thread-bootstrap-projection`.

If you cannot use a beta or upgrade OpenClaw, use a `lossless-claw` release
compatible with your installed OpenClaw version.

## Settings in OpenClaw

Hosts that support the optional `configGroups` manifest field organize the settings
into these sections:

| Section | Settings |
| --- | --- |
| Session capture | Capture behavior, session retention, heartbeat handling, and replay protection |
| Context budget | Context thresholds, fresh-tail retention, and prompt assembly limits |
| Compaction | Summary depth, chunk sizes, fanout, and sweep limits |
| Summaries | Models, summary sizes, instructions, and injected-context filtering |
| Summary reliability | Timeouts, call limits, fallback providers, and circuit breakers |
| Recall | Expansion models, token limits, and delegation timeout |
| External files | Payload offloading, file summaries, and assembly stubs |
| Storage and logging | Database location and independent logging |
| Compatibility | Existing aliases and retired options |

Grouped settings require OpenClaw `2026.9.5` or newer, the first stable release
with the [`configGroups` settings UI](https://github.com/openclaw/openclaw/pull/149246).
Earlier supported hosts, including `2026.9.4` and `2026.9.2`, ignore this
optional metadata and show the complete flat settings form. No upgrade is needed
to keep configuring or running Lossless on those hosts.
Groups do not introduce configuration nesting or change any setting's path,
default, validation, or runtime behavior. The host version requirements above
remain unchanged. Retired options remain ignored; grouping does not reactivate
them.

## Principal-scoped recall

Recall is unrestricted by default. Operators sharing one database among user-facing
agents can opt in under `plugins.entries.lossless-claw.config`:

```json
{
  "conversationScopePolicy": {
    "mode": "principal",
    "unrestrictedAgents": ["main"]
  }
}
```

Principal mode bounds `lcm_grep`, `lcm_describe`, `lcm_expand`, and
`lcm_expand_query` to the caller's host-supplied session identity. Keys shaped
`agent:<agent>:<channel>:direct|group|channel:<id>` on `telegram`, `discord`, or
`line` share a principal through those first five colon-separated segments,
including any thread suffix. A final
`:heartbeat` is removed. Other valid `agent:<agent>:...` keys, including custom or
unknown channels, use their exact key.
Different agents, channels, DM recipients, and groups remain separate. Archived
segments remain readable within the same principal.

`allConversations: true` searches multiple conversations within that principal;
an explicit foreign `conversationId`, summary ID, or file ID cannot expand it.
Missing/non-agent host keys, missing owners, and empty permitted sets fail closed.
Tool parameters cannot select another principal. Owner checks precede direct-ID
content/file reads and creation of delegated expansion grants. Delegated children
retain their existing grant scope and access to their own exact active child
conversation; neither this policy nor an unrestricted-agent exception widens grants.

This is in-process recall-tool policy, not an OS isolation boundary. It does not
isolate database/CLI access, automatic context assembly, or other host tools. Use
separate OS-protected databases/workspaces for untrusted tenants. The default
and operator exceptions preserve existing global-recall deployments. No new host
API or OpenClaw minimum version is required.
The policy trusts the host's session key and stored conversation ownership. It
does not defend against database writers or repair corrupted cross-owner summary
DAG/message links; normal per-conversation DAG integrity remains a prerequisite.

## Recall tool availability

Lossless declares `lcm_grep`, `lcm_describe`, `lcm_expand`, and
`lcm_expand_query` for OpenClaw's `coding`, `messaging`, and `full` tool
profiles. It also marks these read-only recall operations as safe to replay
after an incomplete model turn. Explicit operator deny rules remain
authoritative, and the `minimal` profile does not include the tools.

OpenClaw `2026.8.1-beta.3` is the first release that supports manifest profile
contributions. Earlier supported OpenClaw releases require adding the Lossless
plugin to `tools.alsoAllow`:

```json
{
  "tools": {
    "profile": "coding",
    "alsoAllow": ["lossless-claw"]
  }
}
```

The optional programmatic `status` / `doctor` control surface requires
a host that separately advertises context-engine capabilities/control dispatch.
That host contract is not covered by the baseline plugin API version above. As
of this documentation update, no stable OpenClaw release includes those gateway
endpoints; downstream control planes should probe host capabilities and treat
control as unavailable until `openclaw/openclaw#98060` or an equivalent stable
host contract lands. The plugin's normal context-engine behavior and slash
commands continue to work on the baseline supported OpenClaw versions.

Configuration precedence is:

1. Environment variables
2. `plugins.entries.lossless-claw.config`
3. Built-in defaults from [`src/db/config.ts`](../src/db/config.ts)

Most installations only need to override a handful of keys. If you want a complete starting point, use the full example below and then delete entries you do not need.

## OpenClaw conversation-hook trust

OpenClaw builds that protect `before_prompt_build` as a conversation hook
require a host-policy grant so Lossless's static recall policy is included in
the system prompt:

```json
{
  "plugins": {
    "entries": {
      "lossless-claw": {
        "hooks": {
          "allowConversationAccess": true
        }
      }
    }
  }
}
```

This `hooks` object is a sibling of `config`; it is not a Lossless plugin config
key. Without the grant, the context engine still loads, but OpenClaw blocks the
prompt hook and logs the missing setting. Restart OpenClaw after changing the
host policy.

## Complete `plugins.entries.lossless-claw.config` example

```json
{
  "enabled": true,
  "databasePath": "/Users/alice/.openclaw/lcm.db",
  "largeFilesDir": "/Users/alice/.openclaw/lcm-files",
  "ignoreSessionPatterns": [],
  "statelessSessionPatterns": [],
  "skipStatelessSessions": true,
  "hostFallbackMode": "error",
  "contextThreshold": 0.75,
  "contextThresholdOverrides": [
    {
      "name": "large-context-models",
      "match": { "modelContextWindowMin": 900000 },
      "contextThreshold": 0.15,
      "freshTailCount": 16,
      "leafChunkTokens": 12000
    },
    {
      "name": "small-context-models",
      "match": { "modelContextWindowMax": 250000 },
      "contextThreshold": 0.2
    },
    {
      "name": "telegram-sessions",
      "match": { "sessionPattern": "agent:*:telegram:**" },
      "contextThreshold": 0.3
    }
  ],
  "freshTailCount": 64,
  "freshTailMaxTokens": 24000,
  "promptAwareEviction": false,
  "stubLargeToolPayloads": false,
  "newSessionRetainDepth": 2,
  "leafMinFanout": 8,
  "condensedMinFanout": 4,
  "condensedMinFanoutHard": 2,
  "sweepMaxDepth": 1,
  "incrementalMaxDepth": 1,
  "leafChunkTokens": 20000,
  "summaryPrefixTargetTokens": 20000,
  "maxSweepIterations": 12,
  "sweepDeadlineMs": 120000,
  "compactUntilUnderDeadlineMs": 300000,
  "bootstrapMaxTokens": 6000,
  "leafTargetTokens": 2400,
  "condensedTargetTokens": 2000,
  "maxExpandTokens": 4000,
  "conversationScopePolicy": {
    "mode": "unrestricted",
    "unrestrictedAgents": []
  },
  "largeFileThresholdTokens": 25000,
  "summaryProvider": "",
  "summaryModel": "",
  "largeFileSummaryProvider": "",
  "largeFileSummaryModel": "",
  "expansionProvider": "",
  "expansionModel": "",
  "delegationTimeoutMs": 120000,
  "summaryTimeoutMs": 60000,
  "summaryCallWindowMs": 600000,
  "summaryMaxCallsPerWindow": 24,
  "summarySpendBackoffMs": 1800000,
  "timezone": "America/Los_Angeles",
  "pruneHeartbeatOk": false,
  "preserveHeartbeatPoll": false,
  "enableSummaryThinking": true,
  "maxAssemblyTokenBudget": 30000,
  "summaryMaxOverageFactor": 3,
  "fallbackMaxTokens": 512,
  "customInstructions": "",
  "circuitBreakerThreshold": 5,
  "circuitBreakerCooldownMs": 1800000,
  "replayFloodThresholdExternal": 3,
  "replayFloodThresholdInternal": 32,
  "fallbackProviders": [],
  "proactiveThresholdCompactionMode": "deferred",
  "proactiveMidTurnCompaction": false,
  "independentLogFile": {
    "enabled": true,
    "file": "/tmp/openclaw/lossless-claw-2026-05-19.log",
    "maxFileBytes": 104857600
  },
  "cacheAwareCompaction": {
    "enabled": true,
    "cacheTTLSeconds": 300,
    "maxColdCacheCatchupPasses": 2,
    "hotCachePressureFactor": 4,
    "hotCacheBudgetHeadroomRatio": 0.2,
    "coldCacheObservationThreshold": 3,
    "criticalBudgetPressureRatio": 0.90
  },
  "dynamicLeafChunkTokens": {
    "enabled": true,
    "max": 40000
  },
  "stripInjectedContextTags": [
    "active_memory_plugin",
    "relevant-memories",
    "relevant_memories",
    "hindsight_memories"
  ]
}
```

Notes on the example:

- Values shown are the runtime defaults when a fixed default exists.
- `databasePath` shows the expanded default path shape. Use an absolute path in config rather than `~`.
- `largeFilesDir` shows the expanded default path shape. Both `databasePath` and `largeFilesDir` default to paths under `OPENCLAW_STATE_DIR` (which in turn falls back to `~/.openclaw`).
- `timezone` has no fixed hardcoded default; at runtime it resolves from `TZ` first, then the system timezone. The example uses `America/Los_Angeles`.
- `maxAssemblyTokenBudget` has no default. The example uses `30000` as a realistic cap for a 32k-class model.
- `summaryPrefixTargetTokens` has no fixed default. The example uses `20000`, which matches the derived default for large-context models with the default `leafChunkTokens`.
- `databasePath` is the preferred key. `dbPath` is an accepted alias.
- `largeFileThresholdTokens` is the preferred key. `largeFileTokenThreshold` is an accepted alias.

## Install and enable

Lossless Claw 1.0 stable releases use npm's `latest` channel. The `beta`
channel remains available for prerelease testing.

Install with OpenClaw's plugin installer:

```bash
openclaw plugins install @martian-engineering/lossless-claw@latest
```

If you are running from a local OpenClaw checkout:

```bash
pnpm openclaw plugins install @martian-engineering/lossless-claw@latest
```

Use exact versions only for rollback or reproducible canary testing. OpenClaw treats an exact install spec such as `@martian-engineering/lossless-claw@0.12.0` as pinned, so plugin update sync will not follow newer LCM releases until you return to the moving track:

```bash
openclaw plugins update @martian-engineering/lossless-claw@latest
```

For local plugin development, link a working copy:

```bash
openclaw plugins install --link /path/to/lossless-claw
```

## Reference

### Programmatic context-engine control

When the OpenClaw host supports context-engine control dispatch, lossless-claw
advertises two sanitized operations:

| Operation | Result | Notes |
| --- | --- | --- |
| `status` | `active`, `messageCount` | Reports current LCM conversation state only. |
| `doctor` | `ok`, `warnings[]` | Returns a bounded summary-health warning list without transcript text, paths, or raw provider/debug output. |

The control surface never accepts arbitrary slash commands and never exposes
local database paths, transcript paths, backup paths, credentials, or raw shell
output.

### Core storage and session behavior

| Key | Type | Default | Env override | Purpose |
| --- | --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | `LCM_ENABLED` | Enables or disables lossless-claw without uninstalling it. |
| `databasePath` | `string` | `${OPENCLAW_STATE_DIR}/lcm.db` | `LCM_DATABASE_PATH` | Preferred path for the SQLite database. |
| `dbPath` | `string` | alias of `databasePath` | `LCM_DATABASE_PATH` | Legacy alias for `databasePath`. Prefer `databasePath` in new config. |
| `largeFilesDir` | `string` | `${OPENCLAW_STATE_DIR}/lcm-files` | `LCM_LARGE_FILES_DIR` | Directory where externalized large files and inline images are persisted. Automatically follows the active state directory. |
| `ignoreSessionPatterns` | `string[]` | `[]` | `LCM_IGNORE_SESSION_PATTERNS` | Session-key glob patterns that skip LCM entirely. |
| `statelessSessionPatterns` | `string[]` | `[]` | `LCM_STATELESS_SESSION_PATTERNS` | Session-key glob patterns that may read from LCM but never write to it. |
| `skipStatelessSessions` | `boolean` | `true` | `LCM_SKIP_STATELESS_SESSIONS` | Enforces `statelessSessionPatterns` when enabled. |
| `hostFallbackMode` | `"error" \| "capture-only"` | `"error"` | `LCM_HOST_FALLBACK_MODE` | `error` requires the full agent-run lifecycle. `capture-only` accepts bootstrap, after-turn ingestion, and maintenance so generic CLI runs keep transcript capture and recall without Lossless prompt assembly or host-triggered Lossless compaction. Backend-native compaction remains host-owned. Subagent projection requirements remain strict. |
| `newSessionRetainDepth` | `integer` | `2` | `LCM_NEW_SESSION_RETAIN_DEPTH` | Controls what survives `/new`. `-1` keeps all context, `0` keeps summaries only, higher values keep only deeper summaries. |
| `timezone` | `string` | `TZ` or system timezone | `TZ` | IANA timezone used for timestamp rendering in summaries. |
| `pruneHeartbeatOk` | `boolean` | `false` | `LCM_PRUNE_HEARTBEAT_OK` | Retroactively removes `HEARTBEAT_OK` turn cycles from persisted storage. |
| `preserveHeartbeatPoll` | `boolean` | `false` | `LCM_PRESERVE_HEARTBEAT_POLL` | Keeps OpenClaw heartbeat poll events in LCM storage and assembled context. With `pruneHeartbeatOk` enabled, removes only pure `HEARTBEAT_OK` acknowledgements and preserves the poll and intermediate messages. The env override accepts `1` or `true` to enable; any other value disables. |
| `transcriptGcEnabled` | `boolean` | ignored | none | Retired 0.15 compatibility setting. Lossless accepts the key, ignores its value, and warns at startup. |
| `autoRotateSessionFiles` | `object` | ignored | none | Retired 0.15 compatibility setting. Lossless accepts its former nested shape, ignores its values, and warns at startup. |
| `enableSummaryThinking` | `boolean` | `true` | `LCM_ENABLE_SUMMARY_THINKING` | When true, requests low reasoning budget from the model during summarization calls. Set to false to disable reasoning and keep summarization output concise. |
| `proactiveMidTurnCompaction` | boolean | `false` | — | Request compaction at settled tool boundaries when the projected prompt exceeds the threshold (OpenClaw 2026.12.12+ recommended). |
| `proactiveThresholdCompactionMode` | `"deferred" \| "inline"` | `"deferred"` | `LCM_PROACTIVE_THRESHOLD_COMPACTION_MODE` | Controls whether proactive threshold compaction is deferred into maintenance debt by default or run inline for legacy behavior. |
| `independentLogFile.enabled` | `boolean` | `true` | `LCM_LOG_FILE_ENABLED` | Writes lossless-claw JSONL logs to an independent plugin-owned file in addition to OpenClaw's runtime logger. |
| `independentLogFile.file` | `string` | `/tmp/openclaw/lossless-claw-YYYY-MM-DD.log` | `LCM_LOG_FILE` | Optional log path. A dated `lossless-claw-YYYY-MM-DD.log` path rolls over daily. |
| `independentLogFile.maxFileBytes` | `integer` | `104857600` | `LCM_LOG_MAX_FILE_BYTES` | Size threshold for rotating the active lossless-claw log file to `.1.log` through `.5.log`. |

> **Multi-profile note:** `OPENCLAW_STATE_DIR` (set by the host OpenClaw gateway) controls where state is stored. When two gateways run on the same host (e.g. separate bot personas), each gateway sets its own `OPENCLAW_STATE_DIR` and lossless-claw automatically uses that directory for the database, large-file payloads, auth-profile lookups, and legacy secrets — no per-profile plugin config is needed.

SQLite-backed OpenClaw owns active transcript storage and session-file rotation. Lossless stores durable conversation, summary, and recall data in its own SQLite database.

Lossless accepts the retired `transcriptGcEnabled` and `autoRotateSessionFiles` keys so 0.15 configs continue to load after an upgrade. Their values have no effect in 1.x. Lossless logs one startup warning for each present key; remove the keys after upgrading.

Lossless-claw writes routine operational JSONL logs by default at `/tmp/openclaw/lossless-claw-YYYY-MM-DD.log`, beside OpenClaw's `/tmp/openclaw/openclaw-YYYY-MM-DD.log`. Routine info and debug lines go to the independent file instead of the shared OpenClaw log. Startup banners and warning/error lines still go through OpenClaw's runtime logger so gateway-level startup and failure diagnostics remain visible. The independent file follows the same practical rotation model as OpenClaw: a dated filename rolls over when the local date changes, stale dated files are pruned after 3 days, and an oversized active file is rotated through `.1.log` to `.5.log`.

### Compaction thresholds and summary sizing

The Settings editor displays fixed defaults from the plugin manifest. Automatic values remain unset: Bootstrap Max Tokens uses the greater of 6000 or 30% of Leaf Chunk Tokens (rounded down), so its input shows **Auto** until you choose an override.

| Key | Type | Default | Env override | Purpose |
| --- | --- | --- | --- | --- |
| `contextThreshold` | `number` | `0.75` | `LCM_CONTEXT_THRESHOLD` | Fraction of the active model context window that triggers compaction. |
| `contextThresholdOverrides` | `Array<{ name?: string; match: object; contextThreshold: number; freshTailCount?: integer; leafChunkTokens?: integer }>` | `[]` | none | Optional ordered rules that override `contextThreshold` and, optionally, `freshTailCount` and `leafChunkTokens` by model id, model context-window range, or session glob pattern. |
| `freshTailCount` | `integer` | `64` | `LCM_FRESH_TAIL_COUNT` | Number of recent raw messages protected from compaction. Routine compaction also protects the entire newest user turn; see forced overflow recovery below. |
| `freshTailMaxTokens` | `integer` | unset (25% of the token budget, at least 8 messages) | `LCM_FRESH_TAIL_MAX_TOKENS` | Token cap for the protected fresh tail. When unset, routine compaction, pending summary preparation and assembly cap the tail at 25% of that call's token budget while always keeping the newest 8 messages, so a count-only tail of large tool results cannot leave nothing compactable. An explicit value replaces that default and keeps at least one message. Routine compaction preserves the newest user turn even above the cap. Forced overflow recovery keeps its user and complete recent tool groups; when this is unset, recovery bounds its raw tail to 25% of the recovery target instead. |
| `promptAwareEviction` | `boolean` | `false` | `LCM_PROMPT_AWARE_EVICTION_ENABLED` | When enabled, budget-constrained assembly keeps older evictable items by prompt relevance instead of pure chronology. This improves retrieval under tight budgets, but it can reduce prompt-cache hit rates because the preserved prefix changes as prompts change. |
| `stubLargeToolPayloads` | `boolean` | `false` | `LCM_STUB_LARGE_TOOL_PAYLOADS` | When enabled, evictable tool-result rows backfilled with `messages.large_content` are assembled as `[LCM Tool Output: file_xxx ...]` stubs while the fresh tail stays inline. Requires `scripts/lcm-blob-migrate.mjs`, which defaults to the same large-files root as runtime LCM (`LCM_LARGE_FILES_DIR` or `${OPENCLAW_STATE_DIR}/lcm-files`). |
| `leafMinFanout` | `integer` | `8` | `LCM_LEAF_MIN_FANOUT` | Minimum number of raw messages required before a leaf pass runs. |
| `condensedMinFanout` | `integer` | `4` | `LCM_CONDENSED_MIN_FANOUT` | Number of same-depth summaries needed before condensation is attempted. |
| `condensedMinFanoutHard` | `integer` | `2` | `LCM_CONDENSED_MIN_FANOUT_HARD` | Hard floor for condensation grouping during maintenance and repair flows. |
| `sweepMaxDepth` | `integer` | `1` | `LCM_SWEEP_MAX_DEPTH` | Preferred maximum condensation source depth during routine threshold sweeps. Use `0` for leaf-only and `-1` for unlimited depth. Pressure sweeps may go deeper when summarized context remains above target. |
| `incrementalMaxDepth` | `integer` | alias of `sweepMaxDepth` | `LCM_INCREMENTAL_MAX_DEPTH` | Deprecated alias for `sweepMaxDepth`. Kept so existing configs continue to load. |
| `leafChunkTokens` | `integer` | `20000` | `LCM_LEAF_CHUNK_TOKENS` | Maximum source-token budget for a leaf compaction chunk. Larger chunks reduce sweep frequency at the cost of slower individual summary calls. |
| `summaryPrefixTargetTokens` | `integer` | derived | `LCM_SUMMARY_PREFIX_TARGET_TOKENS` | Optional target for summarized-prefix tokens after a full sweep. If unset, Lossless derives `max(condensedTargetTokens, min(leafChunkTokens, floor(contextThreshold * tokenBudget * 0.5)))`. |
| `maxSweepIterations` | `integer` | `12` | `LCM_MAX_SWEEP_ITERATIONS` | Hard cap on summarizer passes within a single full sweep. On hitting the cap the sweep stops cleanly and returns the partial result; bounds how long a sweep can run on the turn-critical path. |
| `sweepDeadlineMs` | `integer` | `120000` | `LCM_SWEEP_DEADLINE_MS` | Wall-clock budget for a single full sweep, in milliseconds. When exceeded the sweep stops before starting another pass, so a slow or rate-limited summarizer cannot hang the agent turn. |
| `compactUntilUnderDeadlineMs` | `integer` | `300000` | `LCM_COMPACT_UNTIL_UNDER_DEADLINE_MS` | Wall-clock budget for a whole `compactUntilUnder` operation, in milliseconds. `compactUntilUnder` runs up to `maxRounds` sweeps; without this the worst case is `maxRounds × sweepDeadlineMs` (~20 min at the defaults). The deadline is shared into each round's sweep and checked before the next round. |
| `bootstrapMaxTokens` | `integer` | `max(6000, floor(leafChunkTokens * 0.3))` | `LCM_BOOTSTRAP_MAX_TOKENS` | Maximum parent-history tokens imported when a new LCM conversation bootstraps. |
| `leafTargetTokens` | `integer` | `2400` | `LCM_LEAF_TARGET_TOKENS` | Prompt target for leaf summary size. |
| `condensedTargetTokens` | `integer` | `2000` | `LCM_CONDENSED_TARGET_TOKENS` | Prompt target for condensed summary size. |
| `summaryMaxOverageFactor` | `number` | `3` | `LCM_SUMMARY_MAX_OVERAGE_FACTOR` | Hard ceiling multiplier before oversized summaries are deterministically truncated. |
| `fallbackMaxTokens` | `integer` | `512` | `LCM_FALLBACK_MAX_TOKENS` | Maximum token budget for deterministic fallback summaries when the LLM summarizer is unavailable. Values below 64 are ignored. |
| `largeFileThresholdTokens` | `integer` | `25000` | `LCM_LARGE_FILE_TOKEN_THRESHOLD` | Preferred key for the token threshold that routes text attachments into large-file summarization. |
| `largeFileTokenThreshold` | `integer` | alias of `largeFileThresholdTokens` | `LCM_LARGE_FILE_TOKEN_THRESHOLD` | Legacy alias accepted by the runtime. Prefer `largeFileThresholdTokens` in new config. |
| `maxAssemblyTokenBudget` | `integer` | unset | `LCM_MAX_ASSEMBLY_TOKEN_BUDGET` | Optional hard cap for assembly and threshold evaluation, useful with smaller-context models. |
| `maxExpandTokens` | `integer` | `4000` | `LCM_MAX_EXPAND_TOKENS` | Default token cap for `lcm_expand_query` responses. |
| `conversationScopePolicy.mode` | `"unrestricted" \| "principal"` | `"unrestricted"` | none | Opt-in owner confinement for the four recall tools. See [Principal-scoped recall](#principal-scoped-recall). |
| `conversationScopePolicy.unrestrictedAgents` | `string[]` | `[]` | none | Exact operator-listed agent IDs that retain unrestricted top-level recall. Never widens a delegated grant. |

Forked child sessions are also bounded by `bootstrapMaxTokens` during bootstrap
import. This protects the LCM database from importing unbounded parent history,
but the host must still honor the `thread-bootstrap-projection` context-engine
capability for subagent or thread forks so the model starts from the
LCM-assembled compact view instead of unbounded raw parent history.

### Model selection, execution, and prompts

| Key | Type | Default | Env override | Purpose |
| --- | --- | --- | --- | --- |
| `summaryModel` | `string` | `""` | `LCM_SUMMARY_MODEL` | Summarizer model override. Bare model names reuse the chosen provider; `provider/model` strings force a specific provider. |
| `summaryProvider` | `string` | `""` | `LCM_SUMMARY_PROVIDER` | Provider hint used only when `summaryModel` is a bare model name. |
| `largeFileSummaryModel` | `string` | `""` | `LCM_LARGE_FILE_SUMMARY_MODEL` | Large-file summarizer model override. |
| `largeFileSummaryProvider` | `string` | `""` | `LCM_LARGE_FILE_SUMMARY_PROVIDER` | Large-file summarizer provider hint for bare model names. |
| `expansionModel` | `string` | `""` | `LCM_EXPANSION_MODEL` | `lcm_expand_query` sub-agent model override. |
| `expansionProvider` | `string` | `""` | `LCM_EXPANSION_PROVIDER` | `lcm_expand_query` sub-agent provider hint for bare model names. |
| `delegationTimeoutMs` | `integer` | `120000` | `LCM_DELEGATION_TIMEOUT_MS` | Maximum wall-clock budget for delegated expansion work across one `lcm_expand_query` call. Cross-conversation buckets share this deadline. The dynamic tool advertises a `timeoutMs` default with 30 seconds of extra RPC headroom for cancellation, cleanup, and result delivery. |
| `summaryTimeoutMs` | `integer` | `60000` | `LCM_SUMMARY_TIMEOUT_MS` | Maximum time to wait for one model-backed summarizer call. |
| `summaryCallWindowMs` | `integer` | `600000` | `LCM_SUMMARY_CALL_WINDOW_MS` | Rolling window for the per-session summarization spend guard. |
| `summaryMaxCallsPerWindow` | `integer` | `24` | `LCM_SUMMARY_MAX_CALLS_PER_WINDOW` | Maximum model-backed summarization calls per session/window before Lossless opens a non-auth spend backoff. |
| `summarySpendBackoffMs` | `integer` | `1800000` | `LCM_SUMMARY_SPEND_BACKOFF_MS` | Cooldown after the summarization spend guard opens. |
| `customInstructions` | `string` | `""` | `LCM_CUSTOM_INSTRUCTIONS` | Extra natural-language instructions injected into every summarization prompt. |

Summary calls are executed through OpenClaw's `api.runtime.llm.complete` capability. If you configure an explicit Lossless summary model (`summaryModel`, `largeFileSummaryModel`, or `fallbackProviders`), OpenClaw must allow that runtime LLM override under `plugins.entries.lossless-claw.llm.allowModelOverride` and `plugins.entries.lossless-claw.llm.allowedModels`. `openclaw doctor --fix` can add the minimal policy entries for configured Lossless summary models. Delegated expansion calls use OpenClaw's runtime sub-agent layer; explicit `expansionModel` values require `plugins.entries.lossless-claw.subagent.allowModelOverride` and a matching `subagent.allowedModels` entry, or `"*"` if you intentionally trust any expansion target. `openclaw doctor --fix` can add the minimal subagent policy, and `lcm_expand_query` retries once without the override if the host rejects it.

### Fallbacks, circuit breaking, and safety rails

| Key | Type | Default | Env override | Purpose |
| --- | --- | --- | --- | --- |
| `fallbackProviders` | `Array<{ provider: string; model: string }>` | `[]` | `LCM_FALLBACK_PROVIDERS` | Explicit provider/model fallback chain for compaction summarization. Format for env vars is `provider/model,provider/model`. |
| `circuitBreakerThreshold` | `integer` | `5` | `LCM_CIRCUIT_BREAKER_THRESHOLD` | Consecutive auth failures before the summarization circuit breaker trips. |
| `circuitBreakerCooldownMs` | `integer` | `1800000` | `LCM_CIRCUIT_BREAKER_COOLDOWN_MS` | Cooldown before the summarization circuit breaker resets automatically. |
| `stripInjectedContextTags` | `string[]` | `["active_memory_plugin", "relevant-memories", "relevant_memories", "hindsight_memories"]` | `LCM_STRIP_INJECTED_CONTEXT_TAGS` | XML tag names whose blocks are stripped from message content before compaction summarization. Memory/context plugins inject these via `prependContext`; stripping prevents ephemeral retrieval context from polluting compacted summaries. Env var format is comma-separated tag names. Set to `[]` (or empty env string) to disable. |
| `replayFloodThresholdExternal` | `integer` | `3` | `LCM_REPLAY_FLOOD_THRESHOLD_EXTERNAL` | Max replay-like messages allowed in a single SQLite-second for `role=user` before `assertNoReplayTimestampFlood` refuses the batch. Defaults to `3` to preserve replay defense for third-partyly-rebroadcastable input. |
| `replayFloodThresholdInternal` | `integer` | `32` | `LCM_REPLAY_FLOOD_THRESHOLD_INTERNAL` | Max identical messages allowed in a single SQLite-second for `role=tool/assistant/system` before the anti-replay guard refuses the batch. Defaults to `32` to absorb legitimate idempotent sub-agent bursts (same-second tool returns like `{"status":"ok"}`). |

### Nested objects

#### `cacheAwareCompaction`

| Key | Type | Default | Env override | Purpose |
| --- | --- | --- | --- | --- |
| `cacheAwareCompaction.enabled` | `boolean` | `true` | `LCM_CACHE_AWARE_COMPACTION_ENABLED` | Deprecated. Accepted for config compatibility but no longer used for automatic compaction decisions. |
| `cacheAwareCompaction.cacheTTLSeconds` | `integer` | `300` | `LCM_CACHE_TTL_SECONDS` | Deprecated. Accepted for config compatibility; threshold debt no longer waits for cache TTL. |
| `cacheAwareCompaction.maxColdCacheCatchupPasses` | `integer` | `2` | `LCM_MAX_COLD_CACHE_CATCHUP_PASSES` | Deprecated. Automatic cold-cache catch-up passes were removed. |
| `cacheAwareCompaction.hotCachePressureFactor` | `number` | `4` | `LCM_HOT_CACHE_PRESSURE_FACTOR` | Deprecated. Hot-cache raw-history pressure no longer drives automatic compaction. |
| `cacheAwareCompaction.hotCacheBudgetHeadroomRatio` | `number` | `0.2` | `LCM_HOT_CACHE_BUDGET_HEADROOM_RATIO` | Deprecated. Hot-cache budget headroom no longer defers automatic threshold compaction. |
| `cacheAwareCompaction.coldCacheObservationThreshold` | `integer` | `3` | `LCM_COLD_CACHE_OBSERVATION_THRESHOLD` | Deprecated. Cold-cache streaks remain observable telemetry only. |
| `cacheAwareCompaction.criticalBudgetPressureRatio` | `number` | `0.90` | `LCM_CRITICAL_BUDGET_PRESSURE_RATIO` | Deprecated. `contextThreshold` is the only automatic compaction threshold. |

#### `dynamicLeafChunkTokens`

| Key | Type | Default | Env override | Purpose |
| --- | --- | --- | --- | --- |
| `dynamicLeafChunkTokens.enabled` | `boolean` | `true` | `LCM_DYNAMIC_LEAF_CHUNK_TOKENS_ENABLED` | Deprecated. Accepted for config compatibility but no longer used by automatic compaction. |
| `dynamicLeafChunkTokens.max` | `integer` | `max(leafChunkTokens, floor(leafChunkTokens * 2))` | `LCM_DYNAMIC_LEAF_CHUNK_TOKENS_MAX` | Deprecated. With the default `leafChunkTokens=20000`, this resolves to `40000`, but automatic compaction uses `leafChunkTokens`. |

### Threshold full-sweep compaction

Automatic compaction is threshold-only:

- `afterTurn()` evaluates the resolved context threshold against the active token budget
- below threshold, no automatic compaction runs and no leaf debt is recorded
- at or above threshold, inline mode runs a threshold full sweep immediately
- deferred mode records one coalesced `"threshold"` maintenance row and normally drains it in the background or host-approved `maintain()`
- pre-assembly recovery publishes prepared summaries before pressure-driven eviction and can perform one bounded preparation pass if generation is permitted

Lossless still records prompt-cache telemetry for status and diagnostics, but cache hotness no longer delays threshold debt. Legacy `cacheAwareCompaction.*` and `dynamicLeafChunkTokens.*` settings remain accepted so existing OpenClaw config continues to load, but they do not change automatic compaction behavior.

Forced budget recovery first synchronizes OpenClaw's authoritative visible transcript through delta ingestion, including a first turn that has not reached `afterTurn`. It may summarize older, fully matched assistant/tool groups within the current turn while retaining the initiating user and a recent raw suffix bounded by `freshTailCount` and `freshTailMaxTokens`. When `freshTailMaxTokens` is unset, recovery bounds that suffix to 25% of its target token count, so a count-only tail filled with large tool results cannot leave nothing compactable. The same cap applies to earlier turns inside the count-only tail during forced recovery. A tool group is never split across the boundary. Incomplete or ambiguous groups block further in-turn compaction; uncertain transcript coverage refuses this exception. Coverage means every current-turn entry is stored under its own transcript id, in visible order; the only entries exempt are those ingestion never stores, such as the empty provider error a failed overflow request leaves as the newest entry. Persisted messages and tool payloads remain available for recall. Recovery summaries stay in chronological order as untrusted assistant history so they do not become a new user boundary. Routine threshold compaction and pending summary preparation retain their newest-user protection; outside that turn they use the default fresh-tail cap described for `freshTailMaxTokens`. A protected or unresolved suffix can still exceed the provider budget; recovery does not guarantee every overflow is recoverable.

OpenClaw 2026.9.8 may consume terminal assistant `MEDIA:` directives when
delivering attachments, leaving canonical model text plus host-recorded delivery
facts. Recovery can anchor that representation to its original stored response
only when provider identity, the consumed URL sequence, and the remaining
structured payload all match. Original stored bytes are retained. Missing
delivery facts or unrelated changes remain unproven; this does not relax coverage
or add a required host capability on older supported releases.

`contextThresholdOverrides` are optional and never replace the global fallback. Each rule's `match` object can include `model`, `modelContextWindowMin`, `modelContextWindowMax`, and `sessionPattern`; all fields in a rule must match. If several rules match, Lossless picks the highest-specificity rule, then the earliest rule in the array for ties. Exact `model` matches have higher specificity than `sessionPattern` matches, and session-pattern matches have higher specificity than context-window range matches. A matching rule may also set `freshTailCount`, which overrides the global fresh-tail count for assembly and threshold compaction, and `leafChunkTokens`, which overrides the global leaf chunk size for matching threshold sweeps. Threshold selection logs include the chosen threshold, source, rule index/name, token budget, threshold tokens, fresh-tail count, leaf chunk size, model, context-window value, and match reason.

Context-window matchers only apply when the OpenClaw host reports explicit model context-window metadata to Lossless. Lossless does not infer `modelContextWindowMin` or `modelContextWindowMax` matches from the active token budget. If an override must affect assemble-time `freshTailCount` on all currently supported OpenClaw hosts, prefer an exact `model` or `sessionPattern` matcher. The `large-context-models` and `small-context-models` rules in the example above are therefore inert on a host that reports no window size.

To tell that case apart from "the ranges did not cover this model", threshold selection logs `reason=no_override_matched_window_metadata_absent` whenever a window-range rule is configured and the host supplied no window size, instead of the plain `reason=no_override_matched`. Seeing it on every turn means the matchers can never fire on that host.

Full sweeps first run leaf passes until there are no more eligible raw-message chunks outside the fresh tail. Condensation is then driven by summarized-prefix pressure: the routine condensation phase obeys `sweepMaxDepth`, and if the summarized prefix still exceeds `summaryPrefixTargetTokens`, a pressure phase may use `condensedMinFanoutHard` and condense deeper. Total context pressure starts the sweep, but does not by itself force deeper condensation once the raw prefix has been summarized.

A single sweep is bounded by both `maxSweepIterations` (a hard cap on summarizer passes) and `sweepDeadlineMs` (a wall-clock budget). When either limit is reached the sweep stops before starting another pass and returns the consistent partial result built so far, logging a `compactFullSweep stopped at …` warning. This keeps a slow or rate-limited summarizer from hanging the agent turn — remaining context pressure is picked up by the next sweep.

Overflow recovery (`compactUntilUnder`) runs up to `maxRounds` sweeps to drive context under a target. Because every sweep re-arms its own `sweepDeadlineMs`, the whole operation is separately bounded by `compactUntilUnderDeadlineMs` (default 300000): the operation deadline is shared into each round's sweep — a sweep stops at whichever deadline is sooner — and is also checked before starting the next round. On hitting it, `compactUntilUnder` returns the consistent partial result and logs a `compactUntilUnder stopped at …` warning, so the worst case is the operation budget rather than `maxRounds × sweepDeadlineMs`.

OpenClaw separately bounds every context-engine compaction with its own safety timeout (`agents.defaults.compaction.timeoutSeconds`, default 180 s), which is shorter than the default `compactUntilUnderDeadlineMs`. Lossless-claw reports each committed summary pass to the host through `onProgress`, which restarts that idle window, so a recovery that keeps making progress is not cut off mid-operation. OpenClaw builds that include #130973 accept `onProgress`; on older hosts the 180 s timeout still applies, so keep `compactUntilUnderDeadlineMs` at or below it there. When the host aborts (run abort or timeout), the sweep stops before starting another pass and keeps every summary already committed.

### Prompt-aware eviction

When `promptAwareEviction` is enabled:

- the protected fresh tail is still preserved exactly as usual
- only the older evictable prefix is affected
- if the evictable prefix does not fit and the current prompt has searchable terms, lossless-claw keeps the most relevant older items instead of just the newest older items

Tradeoff:

- this can improve retrieval quality when the prompt is asking about an older topic and the assembled context is tight
- it also makes the assembled prefix less stable for providers with prefix-based prompt caching, because different prompts can keep different older items

If Anthropic prompt-cache stability matters more than topical recall under pressure, set `promptAwareEviction: false`.

## Behavior notes

### Summary model resolution

Compaction summarization resolves candidates in this order:

1. `LCM_SUMMARY_MODEL` and `LCM_SUMMARY_PROVIDER`
2. `plugins.entries.lossless-claw.config.summaryModel` and `summaryProvider`
3. OpenClaw's default compaction model
4. Runtime/session provider and model hints from OpenClaw
5. `fallbackProviders`

If `summaryModel` already contains a provider prefix such as `anthropic/claude-sonnet-4-6`, `summaryProvider` is ignored for that candidate.

Lossless does not resolve provider credentials directly for compaction summaries. OpenClaw's runtime LLM layer owns provider/model preparation, auth profiles, OAuth refresh, base URLs, and dispatch. Lossless only selects the requested summary target and passes it to the host runtime, where model override policy is enforced.

A practical starting point for cost-sensitive setups is:

```env
LCM_SUMMARY_MODEL=openai/gpt-5.4-mini
LCM_EXPANSION_MODEL=openai/gpt-5.4-mini
```

### Session pattern matching

`ignoreSessionPatterns` and `statelessSessionPatterns` use full session keys.

- `*` matches any characters except `:`
- `**` matches anything, including `:`

Cron scheduler keys (`agent:<agent>:cron:<job>...`) are isolated automatically when a new runtime `sessionId` reuses the same `sessionKey`. Configure `ignoreSessionPatterns` for cron only when the run should bypass LCM entirely; leave cron sessions included when they need in-run compaction. When OpenClaw exposes its runtime compaction delegate, `/compact` and overflow recovery for ignored sessions fall back to OpenClaw's built-in compaction path instead of LCM's summary DAG. Older hosts that do not expose that delegate keep the previous safe skip behavior.

These examples are storage exclusions, not compaction preferences. Matching sessions do not create LCM conversation rows or store messages in LCM. The `agent:*:**:active-memory:**` pattern is intentionally broad because `**` spans colon-separated session-key segments, including nested prefixes before `active-memory`. The `agent:*:dreaming-narrative-**` example matches OpenClaw memory-core keys built with the `dreaming-narrative-` prefix ([source](https://github.com/openclaw/openclaw/blob/b81666ca6af25c86cc099983a4358cdc5ea9ced8/extensions/memory-core/src/dreaming-narrative.ts)).

Example:

```json
{
  "ignoreSessionPatterns": [
    "agent:*:cron:**",
    "agent:*:**:active-memory:**",
    "agent:*:dreaming-narrative-**"
  ],
  "statelessSessionPatterns": [
    "agent:*:subagent:**",
    "agent:ops:subagent:**"
  ],
  "skipStatelessSessions": true
}
```

### `/new` and `/reset`

Lossless-claw treats OpenClaw reset commands differently:

- `/new` keeps the active LCM conversation and prunes active context according to `newSessionRetainDepth`
- `/reset` archives the active conversation row and creates a fresh active row for the same stable `sessionKey`

This keeps long-term history available while still giving users a real clean-slate reset.

### Mid-turn compaction

OpenClaw 2026.12.5 introduced the optional tool-loop budget and compaction request API.
Use **2026.12.12 or later** so the first request after a retry can use shortened
results from the active turn. On 2026.12.5–2026.12.11 a retry can resend the
original results and exceed the model's limit. Leave this option off if you
cannot upgrade and want the existing turn-boundary behavior.

Set `proactiveMidTurnCompaction` to `true` to compare the projected request size
with `contextThreshold` times the context window after the response reserve.
OpenClaw decides when tool calls have settled. A request may pause the turn for
summarization and incur additional model calls. This option defaults to `false`.
On proactive and emergency retries, only tool results covered by a saved
summary are eligible for replacement in the model's prompt. The original
transcript and call/result order are preserved. Hosts without a tool-loop
budget or transcript reader retain the existing turn-boundary behavior.

When OpenClaw supplies `runtimeContext.requestFromEntryId` during recovery,
Lossless Claw uses that user entry as the start of the request, even if a
notification appeared later. If the ID does not identify a user entry in the
visible transcript, recovery stops rather than guessing. Hosts that omit the
field keep the existing notification-based behavior. No upgrade is required.

### Deferred proactive compaction

`proactiveThresholdCompactionMode` defaults to `deferred`.

- deferred mode records a single coalesced maintenance debt row per conversation
- after-turn threshold pressure records debt with reason `"threshold"`; unresolved pre-assembly pressure uses `"assembly-pressure"`
- `maintain()` consumes threshold debt when the host explicitly opts in to deferred execution
- Maintenance uses a valid current host `runtimeSettings.limits.promptTokenBudget`, then `runtimeContext.tokenBudget`, then the latest host allowance this engine saw for the conversation (for example the last `assemble()` budget), before a queued request or the conservative 128,000-token fallback. After-turn and `commitTurn()` evaluation use the same order, so hosts that omit a budget on the commit path no longer fall back to 128,000 once the conversation has assembled with one; the `tokenBudget not provided; using default 128000` warning is logged only when no host allowance is known. When a lifecycle call also supplies a direct budget, the smaller direct/host-settings allowance wins. These optional settings use the existing OpenClaw 2026.9.2 contract; missing host policy retains conservative behavior. `maxAssemblyTokenBudget` remains a ceiling, not a fallback or model-window declaration.
- A current host allowance supersedes the historical budget stored with deferred debt, including when a previously published batch is revalidated during backoff. Smaller current allowances remain authoritative. The remembered allowance counts as current because it is the newest host value for the conversation. Without a current or remembered allowance, maintenance retains the stricter recorded/request-or-default budget; it does not infer capacity from model names, and the remembered allowance is in-memory only, so it does not survive engine recreation.
- `assemble()` measures the full projection before eviction, including serialized payloads and uncovered volatile live inputs. It tries ready publication above 75% pressure with pending debt, or above the 90% serialized clamp threshold even without debt
- if publication does not reach the configured `contextThreshold` target (capped at 90%), assembly can wait for one bounded foreground preparation pass and publication. Generation respects `maxSweepIterations`, summarizer timeouts, spend limits, cooldowns, and active background ownership; publication does not require generation permission
- assembly rebuilds and remeasures after publication. The `assemble: foreground compaction` log distinguishes `reduced`, `reachedTarget`, `pending`, and `reason`. Remaining work retains debt; protected-tail pressure or unavailable generation falls back to bounded context without deleting persisted history
- old non-threshold debt from earlier builds is revalidated; if the conversation is no longer over threshold, it is cleared as a no-op
- `/lossless status` (`/lcm status` alias) shows the current maintenance state, including pending/running/last-failure details
- status output also surfaces the latest API/cache telemetry as diagnostics, not as a deferral gate
- set `proactiveThresholdCompactionMode` to `inline` only if you need the legacy inline proactive compaction behavior for compatibility

## Environment-only knobs outside plugin config

These settings are not part of `plugins.entries.lossless-claw.config`, but they still affect the system:

| Env var | Default | Purpose |
| --- | --- | --- |
| `OPENCLAW_STATE_DIR` | `~/.openclaw` | Active state directory for the OpenClaw gateway. When set, all path defaults (database, large files, auth profiles, secrets) resolve relative to this directory instead of `~/.openclaw`. Set automatically by OpenClaw for non-default profiles. |
| `LCM_OPENCLAW_DIR` | unset | Lossless shell CLI override for the OpenClaw state directory. Takes precedence over `OPENCLAW_STATE_DIR` for `lcm` commands only. |
| `LCM_TUI_CONVERSATION_WINDOW_SIZE` | `200` | Number of messages `lcm-tui` loads per keyset-paged conversation window. |

## Database operations

The SQLite database lives at `databasePath` or `LCM_DATABASE_PATH`. The default path is `${OPENCLAW_STATE_DIR}/lcm.db` (resolves to `~/.openclaw/lcm.db` when `OPENCLAW_STATE_DIR` is not set).

Inspect it with:

```bash
sqlite3 "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/lcm.db"

SELECT COUNT(*) FROM conversations;
SELECT * FROM context_items WHERE conversation_id = 1 ORDER BY ordinal;
SELECT depth, COUNT(*) FROM summaries GROUP BY depth;
SELECT summary_id, depth, token_count FROM summaries ORDER BY token_count DESC LIMIT 10;
```

Back it up with:

```bash
openclaw backup create --verify
```

The plugin manifest declares the default `lcm.db` and `lcm-files` as durable
backup resources, so OpenClaw 2026.10.10 and later capture `lcm.db` with SQLite's
online backup API (a consistent snapshot, verified in the archive's SQLite
inventory) instead of copying the live database and its `-wal`/`-shm` files.
OpenClaw 2026.9.2 to 2026.10.9 accept the declaration but still copy the files
as bytes. The declaration only covers the default paths under the state
directory: a custom `databasePath` (`LCM_DATABASE_PATH`) or `largeFilesDir`
(`LCM_LARGE_FILES_DIR`) outside it is not covered; back those up yourself.

For a standalone copy, use SQLite's online backup rather than `cp` (copying a
live WAL-mode database can capture a torn state):

```bash
sqlite3 "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/lcm.db" ".backup ${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/lcm.db.backup"
```

Or from a supported OpenClaw chat/native command surface:

```text
/lossless backup
```

## Disabling lossless-claw

To disable the plugin but keep it installed:

```json
{
  "plugins": {
    "entries": {
      "lossless-claw": {
        "enabled": false
      }
    }
  }
}
```

To switch back to OpenClaw's legacy context engine instead:

```json
{
  "plugins": {
    "slots": {
      "contextEngine": "legacy"
    }
  }
}
```

## Stable event identity deduplication

Lossless-claw persists a `stable_event_key` on messages that carry a
`responseId` or tool call id. This prevents duplicate ingestion when the
same semantic event arrives in two different content representations
(typical case: the JSONL transcript is redacted by
`logging.redactPatterns` while the live `afterTurn` batch is not). The key
is derived from the message as follows, in order:

1. assistant messages with `responseId` (or `response_id`):
   `assistant-response:<responseId>`.
2. tool / toolResult messages that represent exactly one tool call id:
   `tool-result:<toolCallId>`.
3. Otherwise, including aggregate tool-result messages: no key is
   persisted, and the row falls back to the existing content-based
   deduplication.

A partial unique index on `(conversation_id, stable_event_key)` ensures
that two rows in the same conversation can never share a key. The
mechanism is independent of `logging.redactPatterns` and requires no user
configuration.
