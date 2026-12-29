# Agent Note: ACP capability cache, lightweight prewarming, and transient startup status

Status: implemented

English | [中文](2026-12-28-acp-startup-cache-prewarm-and-status.zh.md)

## Problem

Opening an ACP conversation previously required waiting for a full CLI spawn, `initialize` handshake, and `session/new` or `session/load` before the Composer could show model or permission choices or accept a message. Cold startup also paid repeated serial `mise ls --json` queries, non-shared `AbortSignal` `shellEnv` loads, double launches when `bypassPermissions` is launch-flag-only, uncoordinated background `listModels` / usage probes competing with foreground sends, immediate teardown of shared ACP processes when the last chat closed, and opaque wait time after sending a message.

## Decision

Speed up ACP connection startup and decouple idle Composer controls from live connections across four coordinated layers while preserving the [ACP boundary contract](2026-12-07-local-runtime-acp-encapsulation.md):

1. **Persisted ACP capability cache (`local_agent.acp_capabilities`)**: `AcpCapabilityCache` stores non-secret SHA-256 launch-fingerprint entries in `MainPersistCacheSchema` (LRU cap 64, stripping `liveOnly` config options, skipping unchanged writes). While disconnected, `buildAcpIdleSessionView` populates `cachedInfo` (or static permission fallbacks before the first live run), allowing immediate sending and offline model, effort, permission, and config selection that persists and reconciles on connect. Cached `bypassOnlyViaLaunch` launches directly with bypass flags in one step. Management-page actions also keep the cache fresh: `ai.local_agents.models` seeds/updates cached models while preserving verified permission/config metadata; sign-in, sign-out, failed checks, version changes, CLI install/upgrade/uninstall, and disabling an agent invalidate stale entries and broadcast refreshed idle views to open sessions; `ai.local_agents.detect` bypasses the 30 s `mise ls` cache.
2. **Transient in-message-list connection status (`data-runtime-status`)**: During `openTurnStream` → `ensureConnection`, `AgentSessionRuntimeService` streams `part-add` / `part-put` updates for `launching`, `handshaking`, `resuming`, `rebuilding`, `creating`, and `configuring` phases to `MessagePartsRenderer` (`liveLayout` side subscription) and `PlaceholderBlock` (100 ms delay), clearing with `data: null` before `admitTurn`. `PersistenceBackend` and `ReplyLedger` exclude `data-runtime-status` from persistence.
3. **Option A lightweight prewarm, shared linger pool, and foreground preemption**: Opening an interactive ACP session invokes `ai.local_agents.set_session_interactive` with `prewarmOnly: true`, spawning and running `initialize` without calling `session/new` or `session/load` (`AcpWarmProcessPool`, 1 per agent, 2 global LRU, 120 s TTL; skips unmaterialized deferred system workspaces). Shared ACP pools in `desktopRuntimePool` keep a 120 s idle linger window after the last chat closes, complementing [Desktop runtime sharing](2026-12-23-desktop-runtime-sharing.md). `AcpRuntimeCoordinator` preempts in-flight background `listModels` and subscription-usage probes for the same scope when foreground startup begins and bounds concurrent handshakes.
4. **CLI resolution and handshake pipeline speedup**: `shellEnv.getRawShellEnv(signal)` shares the in-flight login-shell load without poisoning the cache on caller abort; `BinaryManager.listMiseInstalls` caches `mise ls --json` in memory for 30 s with in-flight deduplication and mutation invalidation; `runtimeDependency` / `cliProgram` batch tool snapshots into a single query; `LocalRuntimeDriver` and `AcpConnection` parallelize workspace/prompt/adapter preparation and overlap browser lease acquisition with process spawn and `initialize`.

## Alternatives considered

- **Full eager `session/new` prewarming**: Rejected because opening unused sessions creates orphan native sessions on disk/remote CLIs, consumes backend quota, and breaks deferred system workspace semantics.
- **No prewarming (pure lazy connect on send)**: Rejected because cold CLI spawn + `initialize` (500 ms–6.6 s on real CLIs) would still stall every first message even when the user already has the conversation open.
- **Persisting `data-runtime-status` in SQLite**: Rejected because startup phases are ephemeral UI feedback and must not pollute saved conversation history or search indexes.

## Consequences

- Idle ACP sessions render cached models, effort levels, and permission modes in 0 ms across restarts, and offline selections persist until reconciled on connect; newly added CLI models appear after the next live connection refreshes the cache passively.
- Prewarmed and lingering ACP processes remain idle in memory for up to 120 s (capped at 2 prewarmed processes globally) and are retired immediately on settings updates or app shutdown.
- Brand-new conversations with unmaterialized deferred system workspaces skip background prewarming to preserve deferred directory creation, while existing conversations and project-bound sessions hit `warmHit: true`.

## Verification

- AC1 — `acpConnectionOptimization.test.ts` (5/5) and `connections.test.ts` (bypass & prewarm cases, 2/2) verify `MainPersistCache` persistence, non-secret hashed keys, `liveOnly` stripping, per-model effort restoration, launch-only bypass single-start, `AcpRuntimeCoordinator` preemption, `desktopRuntimePool` linger, and `AcpWarmProcessPool` claim/LRU/cleanup.
- AC2 — `AgentSessionRuntimeService.workspace.test.ts` (60/60), `acpPermissionPolicy.test.ts` (11/11), `TopicMessageProjection.test.ts` (8/8), `LocalAgentModelControl.test.tsx` (14/14), `PlaceholderBlock.test.tsx` (1/1), `MessagePartsRenderer.test.tsx` (`prompt progress placeholder wiring`, 6/6 including `liveLayout` `data-runtime-status`), and `acpBoundary.test.ts` (8/8) verify offline UI controls, transient status rendering/stripping, and ACP boundary encapsulation.
- AC3 — Ephemeral desktop Electron verification (`CS_DEV_PROFILE_ROOT=.context/verification/acp-verify/profile`, deterministic `mock-acp-peer.mjs` across full app restart) confirms 0 ms cached model/effort display, offline model switch (`Fast Model` → `Pro Model`) applied on send, `warmHit: true` (`spawnAndInitMs: 1 ms` vs `582 ms` cold) with zero pre-send `session/load`, and live transient `正在恢复会话…` / `正在连接智能体…` → `正在创建会话…` states cleared upon reply.
- AC4 — Real local CLI benchmarks on macOS (`mise ls --json`, `opencode acp`, `copilot --acp --stdio`): batched `mise ls` drops from 42.6 ms (3x serial) to 12.3 ms cold (-71.2%) and 0.05 ms TTL hit (-99.9%); `opencode acp` drops from 1063.2 ms cold to 312.2 ms prewarmed (-70.6%) and 5.4 ms linger reuse (-99.5%); `copilot --acp --stdio` drops from 5255.1 ms cold to 4690.9 ms prewarmed (-10.7%) and 1251.7 ms linger reuse (-76.2%); cached launch-only `bypassPermissions` eliminates the second launch (-50%).
