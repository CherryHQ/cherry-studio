# Agent Note: Native fork across local harnesses

Status: implemented

English | [中文](2026-12-30-local-harness-native-fork.zh.md)

## Problem

Built-in runtimes (`pi-durable` and `claude-code`) support lossless native session fork and in-place edit-and-resend via `AgentSessionRuntimeDriver.fork` and `isForkCheckpoint`. Previously, every local harness behind `LocalRuntimeDriver` (`type = 'local'`: Local Claude CLI, Codex App Server, ACP agents such as Google Antigravity, Kiro, OpenCode, and Pi ACP, and Cursor SDK) lacked `fork` and `isForkCheckpoint`.

As a result, every fork on a local harness fell back to the rebuild path from [Arbitrary-message fork with rebuilt native context](../feature/2026-12-26-arbitrary-message-fork-with-rebuild.md): the child session was published with zero `agent_session_context` rows, opening the child immediately displayed a same-agent `ContextHandoffDivider` (for example `Google Antigravity → Google Antigravity`), and the first turn started a brand-new native session seeded with lossy reference history (1,500-character tool output truncation, 256-character error truncation, and no native compaction state).

## Current behavior and evidence

| Harness (`runtimeKind` / `protocol`) | Native protocol capability (verified) | Shipped Cherry Studio behavior |
| --- | --- | --- |
| Built-in `pi-durable` | `tx.forkConversation` at any entry checkpoint | Native fork + native edit-and-resend (`fork: available`, `forkTurn: available`). |
| Built-in `claude-code` | `sdk.forkSession` up to `messageUuid` | Native fork + native edit-and-resend (`fork: available`, `forkTurn: available`). |
| `local` / `claude` | Shared Claude JSONL store and `sdk.forkSession` up to `messageUuid` | `LocalClaudeConnection` emits `local/claude` checkpoints; `localClaudeDriver.fork` natively forks head, arbitrary historical turns, and edit-and-resend (`fork: available`, `forkTurn: available`). |
| `local` / `codex` | `codex app-server` `thread/fork` accepts `threadId`, inclusive `lastTurnId`, `cwd`, `excludeTurns: true` (0.145+), and `thread/unarchive` | `CodexSession` emits `turnId`, `CodexSessionHost` persists `local/codex` checkpoints, and `codexDriver.fork` natively forks head, historical turns, and edit-and-resend (`fork: available`, `forkTurn: available`). |
| `local` / `acp` (e.g. `antigravity-acp`, `kiro`, `opencode`, `pi-acp`, `kimi`, `trae`) | Standard ACP `session/fork` (`sessionCapabilities.fork`), capability-gated `additionalDirectories` / `systemPrompt`, Session Cursors (`cursor_update` → `cursorId`), plus Kiro v3 `_meta.kiro.messageId`. Bundled `pi-acp@0.0.34` patch exposes standard `session/fork` + `cursor_update` over Pi v3 JSONL. | `AcpConnection` persists `local/acp` checkpoints (with `cursorId` / `turnForkMeta` when emitted) and registers idle live connections (`tryForkLiveAcpSession`); `acpDriver.fork` supports head-only and turn-bounded native fork (`fork: if-advertised`, `forkTurn: if-advertised`). |
| `local` / `grok-build` (ACP), `dsh`, `amp-acp` | Live probes confirm `grok 2.0.9`, `dsh 0.0.1`, and `amp-acp 0.13.0` omit `sessionCapabilities.fork` (and `grok --fork-session` cannot clone headlessly without a prompt). | Rebuild fallback. `AcpCapabilityCache` caches `fork: false` so offline forks short-circuit without spawning `AcpManagement`; activates automatically when upstream advertises `sessionCapabilities.fork`. |
| `local` / `cursor` (`@cursor/sdk@1.5.0`) | SDK exposes no native fork API. | Rebuild fallback (`fork: unavailable`, `forkTurn: unavailable`, short-circuited declaratively). |

Existing overlapping decisions:

- **[Arbitrary-message fork with rebuilt native context](../feature/2026-12-26-arbitrary-message-fork-with-rebuild.md) (partial extension — cross-linked):** Retains rebuild fallback for every boundary without a valid native fork path (failed/paused replies, user messages, legacy rows, non-head boundaries on head-only runtimes, unsupported runtimes, and native preparation fallbacks). This decision extends native-first fork to `local` harnesses.
- **[Agent thread harness ownership](2026-12-02-agent-thread-harness-ownership.md) (preserved):** Preserves `agent_session_context` ownership (`runtimeKind: 'local'`, `localProviderId`, `nativeThreadId`, `status`, `handoffStatus`).
- **[Seamless session Agent switching](2026-12-06-seamless-session-agent-switching.md) (preserved):** Publishing an active `local` context for the forked child causes `planSessionTransitionTx` to resolve `reuse` and `previewSessionTransition` to return `none`, eliminating the spurious same-agent `ContextHandoffDivider`.

## Bounded context and domain model

Three bounded contexts collaborate during a fork or edit-and-resend:

1. **Product Fork Orchestrator** (`AgentSessionForkOperations`, `AgentSessionForkService`, `historyActions.ts`):
   - Owns transactional prefix reading, context grouping, fork boundary resolution, workspace copy/provisioning, fork resource journaling, and atomic SQLite publication.
   - Remains harness-agnostic, using one domain distinction on native checkpoints and fork results: **fork boundary scope**:
     - `turn-bounded`: runtime natively truncates history at the checkpoint's turn/message identity (`pi-durable`, `claude-code`, `local/claude`, `local/codex`, and `local/acp` checkpoints carrying a post-assistant ACP `cursorId` or Kiro v3 `turnForkMeta`). Safe for arbitrary historical turns, edit-and-resend, and concurrent source appends after the boundary.
     - `head-only`: runtime clones only the live tail of the native session (`local/acp` checkpoints without `cursorId` or `turnForkMeta`). Safe **only** when the selected boundary is the exclusive native tail of that `sourceContextId` and no turn is admitted to that context concurrently.
2. **Local Runtime Fork Router** (`LocalRuntimeDriver`):
   - Owns `runtime: 'local'` checkpoint validation (`isForkCheckpoint(value, binding)`), declarative `fork === 'unavailable'` short-circuiting, and protocol dispatch (`claude`, `codex`, `acp`; `cursor` throws `runtime_unsupported`).
   - Resolves the owning agent's `LocalAgentConfiguration` and `instructions` (`systemPrompt`) via `sourceSessionId` / `localProviderId` so fork operations inherit the exact CLI binary, credentials, overlay home, and environment used at runtime.
3. **Local Protocol Fork Adapters** (`localClaudeDriver`, `codexDriver`, `acpDriver` + their workspace runtime packages):
   - Emit opaque `RuntimeForkCheckpoint` values under `runtime: 'local'`, discriminated by `protocol`:
     - **Local Claude**: `{ runtime: 'local', protocol: 'claude', runtimeSessionId: string, messageUuid: uuid, configDir: string }` (`turn-bounded`).
     - **Codex**: `{ runtime: 'local', protocol: 'codex', threadId: string, turnId: string }` (`turn-bounded`).
     - **ACP**: `{ runtime: 'local', protocol: 'acp', sessionId: string, presetId?: string, cursorId?: string, turnForkMeta?: Record<string, unknown> }` (`turn-bounded` when `cursorId` or `turnForkMeta` is present; otherwise `head-only`).
   - Declare static `fork` and `forkTurn` capabilities (`'available' | 'if-advertised' | 'unavailable'`) on `AGENT_RUNTIME_CAPABILITIES`, every `LocalAgentPreset` (`forkCapabilities`), and `LocalRuntimeCapabilitiesSchema`, and persist live handshake-discovered `fork` / `forkTurn` flags in `LocalAgentSessionInfo` and `AcpCapabilityCache` so offline forks on unsupported presets or cached non-forking ACP CLIs short-circuit with zero cold spawn.
   - Translate native wire calls (`sdk.forkSession`, `thread/fork`, `session/fork`) into `RuntimeForkResult` (`resumeToken`, remapped `checkpoints`, `publish` artifacts, and `strictContextTail` flag when head-only).

## Ownership and boundaries

```text
AgentSessionForkOperations (orchestration, prefix snapshot, journal, fallback)
        |
        | resolveForkBoundary + boundary.fork(RuntimeForkInput)
        v
LocalRuntimeDriver (type = 'local', checkpoint validation + protocol routing)
        |
        +---> localClaudeDriver -> forkClaudeSession (JSONL worker + file publish)
        +---> codexDriver       -> forkCodexThread   (app-server thread/fork + lastTurnId)
        +---> acpDriver         -> tryForkLiveAcpSession / AcpManagement.forkSession (ACP session/fork + cursorId / Kiro messageId)
        +---> cursorDriver      -> unsupported (falls back to rebuild)
        |
        v
AgentSessionForkService.commitTx (atomic DB publication + strictContextTail guard)
```

- `AgentSessionMessageBackend` / `AgentSessionRuntimeService` remain the sole persistence writers of `forkAnchor` on settled `status === 'success'` assistant turns (`LocalConnection.finish` and `LocalClaudeConnection.completedTurn` emit `forkAnchor` on `turn-complete`).
- `packages/agent-runtime-codex` owns exposing `turnId` on `CodexSessionEvent['finished']`, `forkCodexThread` over `withManagementClient`, and `fork` / `forkTurn` session info flags.
- `packages/agent-runtime-acp` owns standard ACP wire behavior only: parsing raw `initialize` `sessionCapabilities.fork` (preserving opaque `fork._meta`), `additionalDirectories`, and `systemPrompt`; advertising `clientCapabilities.session.cursors: {}`; observing and consuming raw `cursor_update` frames (tracking forkable post-assistant cursors per turn); exposing capability-gated `agent.fork` and generic `AcpHarnessAdapter` extension hooks (`supportsTurnFork` / `validateForkRequest`) on both `AcpManagementAgent` and live `buildAcpRuntime` connections; and dropping transient updates for detached forked sessions.
- `packages/agent-runtime-kiro-acp` owns all Kiro-specific `_meta.kiro.messageId` logic: inspecting `forkCapabilities.meta.kiro.messageId` in `supportsTurnFork` / `validateForkRequest`, capturing `user_message_id_assigned` from `session_info_update._meta.kiro`, and exposing `{ kiro: { messageId } }` via `readTurnForkMeta()`.
- `patches/pi-acp@0.0.34.patch` owns bridging standard ACP `session/fork` + post-turn `cursor_update` onto Pi v3 JSONL branching (parent re-chaining, label recreation, compaction `firstKeptEntryId` remapping) without vendor extensions.
- `AgentSessionForkService` owns verifying that no message was attached to a `strictContextTail` source context after the prefix snapshot, both before native preparation (fast pre-check) and inside `commitTx` (authoritative transactional guard).

## Invariants

1. **Binding match (`INV-LOCAL-FORK-01`):** `LocalRuntimeDriver.isForkCheckpoint(value, binding)` returns `true` only when `value` parses against one of the three `local` checkpoint schemas and, whenever `binding` is provided, the checkpoint's native thread ID (`runtimeSessionId` / `threadId` / `sessionId`) equals `binding.nativeThreadId`.
2. **Head-only tail exclusivity (`INV-LOCAL-FORK-02`):** A `head-only` native fork (standard ACP `session/fork`) executes and commits if and only if:
   - the selected boundary row is the latest row in SQLite linked to `sourceContextId` (no descendant, sibling, pending, or streaming row exists for that `sourceContextId` outside the copied prefix),
   - no live turn is currently active on `sourceSessionId` for that `sourceContextId`, and
   - `commitTx` re-verifies inside the write transaction that no row was added to `sourceContextId` after the prefix read.
   Violating any condition never publishes a diverged native context; it falls back to rebuild (`history_changed` / `unsupported_checkpoint`).
3. **Edit-and-resend head-only exclusion (`INV-LOCAL-FORK-03`):** Because in-place edit-and-resend always forks at a predecessor boundary strictly earlier than the replaced turn, `head-only` checkpoints (ACP without `cursorId` or `turnForkMeta`) are ineligible for native edit-and-resend and always fall back to the existing rebuild-edit path. `turn-bounded` checkpoints (`local/claude`, `local/codex`, and turn-bounded `local/acp` carrying `cursorId` or `turnForkMeta`) are eligible for native edit-and-resend.
4. **Remapped checkpoint parity (`INV-LOCAL-FORK-04`):** Every `RuntimeForkResult` returns `checkpoints.length === input.checkpoints.length` with every remapped checkpoint pointing to the new `resumeToken` (`runtimeSessionId` / `threadId` / `sessionId`), preserving the existing `AgentSessionForkOperations` contract (`history_corrupt` on mismatch). For ACP, session-scoped `cursorId` and `turnForkMeta` are stripped from remapped child checkpoints so child sessions never replay stale source-session cursor or message IDs.
5. **Cross-workspace honesty (`INV-LOCAL-FORK-05`):** Every local fork adapter passes `input.targetCwd` to its native fork API (`forkWorker`, `thread/fork`, `session/fork`). If an external runtime refuses a cross-directory fork or returns an empty/identical session ID, the adapter throws `AgentSessionForkError('unsupported_checkpoint' | 'history_corrupt')`, triggering clean rebuild fallback rather than binding a broken native session.
6. **Lossless handoff suppression (`INV-LOCAL-FORK-06`):** After a native local fork commits an active `agent_session_context` with `runtimeKind: 'local'`, `localProviderId`, and `nativeThreadId: result.resumeToken`, `planSessionTransitionTx` resolves `reuse` and `previewSessionTransition` returns `{ kind: 'none' }`. No same-agent `ContextHandoffDivider` is displayed and no reference history is injected on the child's first turn.

## Lifecycle, failure, and recovery

| Scenario | Shipped behavior |
| --- | --- |
| Fork Local Claude at any settled turn or edit-and-resend | `LocalClaudeConnection` emits `local/claude` checkpoint; `localClaudeDriver.fork` reuses `forkClaudeSession` worker, remaps `runtime: 'local', protocol: 'claude'` checkpoints, publishes JSONL via `AgentSessionForkOperations.publish`, and commits active context. Crash before commit is cleaned by existing fork journal recovery. |
| Fork Codex at any settled turn or edit-and-resend | `CodexSessionHost` emits `local/codex` checkpoint with `{ threadId, turnId }`; `codexDriver.fork` calls `thread/fork({ threadId, lastTurnId, cwd: targetCwd, excludeTurns })` (unarchiving first if archived), remaps every checkpoint's `threadId` to the returned thread ID, and commits active context. |
| Fork ACP agent advertising `sessionCapabilities.fork` (e.g. Antigravity, OpenCode, Kiro v3, Pi ACP) | When an idle live `AcpConnection` already owns `sessionId`, `acpDriver.fork` reuses its running channel via `tryForkLiveAcpSession` (avoiding cold spawn and short-circuiting unsupported agents without spawning); offline cached non-forking agents short-circuit via `hasCachedAcpForkUnsupported`; otherwise it falls back to `AcpManagement.forkSession`. Capability-gated `additionalDirectories` and `systemPrompt` are forwarded. Head-only checkpoints require exclusive tail + idle guard (`strictContextTail: true`); turn-bounded checkpoints (`cursorId` or Kiro v3 `turnForkMeta`) fork at any historical turn or edit-and-resend (`strictContextTail: false`). |
| Fork head-only ACP agent at non-head historical message or edit-and-resend | Tail guard detects messages on `sourceContextId` beyond the boundary (and `isHeadOnlyLocalForkCheckpoint` returns `true`); skips `session/fork` and falls back cleanly to rebuild. |
| Concurrent turn starts on source ACP session while `session/fork` is in flight | `commitTx` detects a new message on `sourceContextId` (`strictContextTail` check fails) and rejects with `AgentSessionForkError('history_changed')`, rolling back to rebuild fallback without publishing diverged history. |
| Fork ACP agent without `sessionCapabilities.fork` (e.g. Grok Build, DSH, Amp) or Cursor SDK | Declarative `unavailable`, live connection short-circuit, cached `fork: false`, or adapter throws `AgentSessionForkError('runtime_unsupported')`; `AgentSessionForkOperations` falls back cleanly to rebuild. |
| External CLI binary missing, auth expired, rollout missing, or RPC error (`-32002`, `-32601`, `-32602`) | Adapter maps protocol/history errors to rebuild-fallback `AgentSessionForkError` reasons (`runtime_unsupported`, `history_missing`, `unsupported_checkpoint`); cancellation (`AbortSignal`), workspace provisioning failure, and source-change errors keep existing hard-failure + cleanup semantics. |
| Source session had older turns without checkpoints (pre-upgrade local history) | `resolveForkBoundary` returns `legacy_history`; rebuild fallback handles it transparently without error. |

## Falsifiable assumptions and revisit conditions

1. **Codex `thread/fork` preserves prior `turnId` values in the forked rollout** so remapping `{ threadId: newThreadId, turnId: old.turnId }` keeps ancestor checkpoints valid for subsequent child-of-child forks. *Revisit condition:* If a Codex release regenerates `turnId`s during `thread/fork`, query `thread/turns/list` on the forked thread to remap `turnId`s by index (or clear non-head ancestor checkpoints).
2. **`grok 2.0.9`, `dsh 0.0.1`, and `amp-acp 0.13.0` do not yet advertise `sessionCapabilities.fork`** (and `grok --fork-session` cannot clone headlessly without a prompt). *Revisit condition:* When upstream CLIs advertise `sessionCapabilities.fork` in ACP `initialize`, generic ACP native fork activates automatically with zero per-preset code (and `AcpCapabilityCache` invalidates automatically on version change).
3. **Standard ACP `session/fork` is head-only unless turn cursors or preset metadata are advertised:** Most ACP CLIs today (e.g. Antigravity, OpenCode, Kimi, TRAE) do not yet emit post-assistant `cursor_update` frames, whereas Pi ACP (via `pi-acp@0.0.34.patch`) emits standard `cursor_update` and Kiro v3 advertises `fork._meta.kiro.messageId: true`. *Revisit condition:* As more ACP CLIs ship Session Cursors (`cursor_update` with `capabilities.fork`), turn-bounded ACP fork and native edit-and-resend activate automatically with zero per-preset code.
4. **Local Claude CLI shares the Claude JSONL project-directory storage layout** with built-in Claude Code. *Revisit condition:* If local Claude CLI diverges from `{configDir}/projects/{slug}/{sessionId}.jsonl`, fall back to SDK/CLI-mediated fork for `local/claude`.

## Alternatives considered

1. **Merge Cursor SDK and Grok Build now (following `t3code` PR #46363):** Rejected for this change. `@cursor/sdk@1.5.0` has no native fork API, so merging does not improve Grok fork capability while entangling credential migration (`XAI_API_KEY` / SuperGrok vs `CURSOR_API_KEY`), legacy Grok ACP history deprecation, and branding changes. Tracked as an independent product decision.
2. **Fork Grok via deferred CLI `--fork-session` on first child prompt:** Rejected. It breaks the synchronous child-context contract (child still has no `nativeThreadId` at fork time), conflicts with `grok agent stdio` ACP session management (`grok` rejects `--session-id` with `--fork-session`), and forces every child session through a separate CLI launch mode.
3. **Put Kiro `_meta.kiro.messageId` logic inside generic `@cherrystudio/agent-runtime-acp`:** Rejected. Keeps `@cherrystudio/agent-runtime-acp` strictly standard ACP with opaque `forkCapabilities.meta` and generic `AcpHarnessAdapter` hooks (`supportsTurnFork` / `validateForkRequest`), isolating Kiro-specific logic in `@cherrystudio/agent-runtime-kiro-acp`.
4. **Call ACP `session/fork` without a tail guard for historical messages:** Rejected. It silently copies turns after the fork boundary into the child's native context, violating product-vs-native history equivalence.
5. **Hide same-agent `ContextHandoffDivider` in the UI instead of implementing native fork:** Rejected. Hiding the divider masks real lossy truncation and compaction loss; implementing native fork solves the root cause while preserving honest handoff disclosure whenever rebuild genuinely occurs.

## Decision

Native fork across local harnesses is implemented in four layered parts:

1. **Runtime package primitives (`packages/agent-runtime-codex`, `packages/agent-runtime-acp`, `packages/agent-runtime-kiro-acp`, `patches/pi-acp@0.0.34.patch`):**
   - `packages/agent-runtime-codex` emits `threadId`/`turnId` on `CodexSessionEvent['finished']`, exports `forkCodexThread` (`thread/fork` with `lastTurnId`, `cwd`, `excludeTurns: true` on `atLeast(145)`, plus `thread/unarchive` retry), and sets `fork: true` / `forkTurn: true` in session info.
   - `packages/agent-runtime-acp` inspects raw `initialize` and `cursor_update` frames in `TransformStream`, advertises `clientCapabilities.session.cursors: {}`, exposes capability-gated `fork` and standard `forkCapabilities` (with opaque `meta`) on both `AcpManagementAgent` and live `buildAcpRuntime` connections, and delegates vendor `_meta` validation/turn-fork capability checks to `AcpHarnessAdapter` (`supportsTurnFork` / `validateForkRequest`).
   - `packages/agent-runtime-kiro-acp` owns Kiro v3 `_meta.kiro.messageId` checks and `user_message_id_assigned` turn metadata tracking.
   - `patches/pi-acp@0.0.34.patch` adds standard ACP `session/fork` + post-turn `cursor_update` over Pi v3 JSONL session branching.
2. **Declarative capabilities & ACP cache (`packages/agent-runtime/src/capabilities.ts`, `cli.ts`, `agentRuntimeCapabilities.ts`, `localAgents.ts`, `localAgent.ts`, `AcpCapabilityCache.ts`):**
   - Declares `fork` and `forkTurn` (`'available' | 'if-advertised' | 'unavailable'`) across `AGENT_RUNTIME_CAPABILITIES`, every `LocalAgentPreset`, and `LocalRuntimeCapabilitiesSchema`.
   - Surfaces live `fork` / `forkTurn` on `LocalAgentSessionInfo`, persists them in `CachedAcpCapabilities`, and short-circuits offline forks via `hasCachedAcpForkUnsupported`.
3. **Local fork checkpoint & driver contract (`src/main/ai/runtime/localFork.ts`, `LocalRuntimeDriver.ts`, `AgentSessionForkOperations.ts`, `AgentSessionForkService.ts`, `localContext.ts`, `AgentChatContextProvider.ts`):**
   - Defines `LocalForkCheckpointSchema` discriminated by `protocol: 'claude' | 'codex' | 'acp'`, `isHeadOnlyLocalForkCheckpoint`, and `strictContextTail` enforcement with transactional tail verification and rebuild fallback on concurrent tail races.
   - Emits checkpoints from `LocalClaudeConnection`, `CodexSessionHost`, and `AcpConnection` on settled successful turns.
4. **Protocol adapters (`localClaudeDriver.ts`, `codexDriver.ts`, `acpDriver.ts`):**
   - `localClaudeDriver.fork` reuses `forkClaudeSession` and remaps `local/claude` checkpoints.
   - `codexDriver.fork` calls `forkCodexThread` with `lastTurnId` and `targetCwd` and remaps `threadId`.
   - `acpDriver.fork` supports both head-only and turn-bounded ACP forks, reuses idle live `AcpConnection` channels via `tryForkLiveAcpSession`, short-circuits cached unsupported CLIs offline, forwards capability-gated `systemPrompt`/`additionalDirectories`, and strips source-scoped `cursorId`/`turnForkMeta` on remapped child checkpoints.

## Compatibility and migration

- Zero SQLite schema migrations: `agent_session_context` and `agent_session_message` already store opaque `RuntimeForkAnchor` JSON and `runtimeKind: 'local'` contexts.
- Existing pre-upgrade local sessions without checkpoints continue to work via `legacy_history` → rebuild fallback.
- Existing `pi-durable` and `claude-code` fork/edit paths remain unchanged.
- Existing rebuild fallback for Cursor SDK, Grok Build / DSH / Amp ACP, head-only non-head ACP forks, failed/paused replies, and user-message forks remains unchanged.

## Consequences

- Forking a Local Claude, Codex, Antigravity, OpenCode, Kiro v3, Pi ACP, or other `sessionCapabilities.fork`-advertising ACP session produces an active native `local` context with zero spurious same-agent `ContextHandoffDivider` and no lossy history rebuild.
- Turn-bounded local harnesses (`local/claude`, `local/codex`, Kiro v3, Pi ACP, and any ACP agent emitting forkable post-assistant `cursor_update`) also support arbitrary historical forks and native in-place edit-and-resend.
- Idle live ACP sessions fork over their existing stdio channel without cold-spawning a second CLI process, and unsupported presets or cached non-forking ACP CLIs short-circuit immediately without cold spawning.
- External CLIs that mutate their own session store before SQLite `commitTx` (`thread/fork`, `session/fork`) can leave an unreferenced external session if a concurrent tail race rolls back `commitTx`; SQLite remains consistent and never binds diverged history.

## Verification

- AC1 — `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts src/main/ai/runtime/claudeCode/__tests__/LocalClaudeConnection.test.ts`: verifies `LocalClaudeConnection` emits validated `local/claude` checkpoints and `LocalRuntimeDriver` natively forks historical turns without same-agent handoff preview.
- AC2 — `pnpm --filter @cherrystudio/agent-runtime-codex exec vitest run tests/launcher.test.ts tests/session.test.ts` and `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts src/main/ai/runtime/codex/__tests__/CodexSessionHost.test.ts`: verifies `turnId` emission, `forkCodexThread` (`lastTurnId`, `cwd`, `excludeTurns`, `thread/unarchive` retry), historical fork, and native edit-and-resend.
- AC3 — `pnpm --filter @cherrystudio/agent-runtime-acp exec vitest run tests/fork.test.ts tests/runtime.test.ts tests/desktopWire.test.ts`, `pnpm test:agent-runtime-pi-acp`, and `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts src/main/ai/runtime/acp/__tests__/acpConnectionOptimization.test.ts`: verifies raw `sessionCapabilities.fork` parsing, capability-gated `additionalDirectories`/`systemPrompt`/`cursorId`/`_meta`, Kiro v3 `user_message_id_assigned`, Pi ACP `cursor_update` + cross-workspace `session/fork`, live connection reuse (`tryForkLiveAcpSession`), and cached `fork`/`forkTurn` persistence.
- AC4 — `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts src/main/ai/agentSession/fork/__tests__/publication.test.ts src/main/ai/agentSession/fork/__tests__/historyActions.test.ts src/main/ai/agentSession/__tests__/localEditRebuild.test.ts`: verifies head-only ACP non-head forks, edits, busy sources, and concurrent tail races never publish diverged native contexts and cleanly fall back to rebuild.
- AC5 — `pnpm exec vitest run src/shared/ai/__tests__/acpBoundary.test.ts src/shared/ai/__tests__/agentRuntimeCapabilities.test.ts` and `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts`: verifies declarative `fork`/`forkTurn` capabilities across all presets, offline cached `fork: false` short-circuit, unsupported ACP/Cursor/legacy/RPC fallbacks, and `AbortSignal` cancellation preservation.
