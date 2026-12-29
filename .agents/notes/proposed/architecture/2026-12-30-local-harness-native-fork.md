# Agent Note: Native fork across local harnesses

Status: proposed

English | [中文](2026-12-30-local-harness-native-fork.zh.md)

## Problem

Built-in runtimes (`pi-durable` and `claude-code`) support lossless native session fork and in-place edit-and-resend via `AgentSessionRuntimeDriver.fork` and `isForkCheckpoint`. Every local harness behind `LocalRuntimeDriver` (`type = 'local'`: Local Claude CLI, Codex App Server, ACP agents such as Google Antigravity, Kiro, and OpenCode, and Cursor SDK) currently lacks `fork` and `isForkCheckpoint`.

As a result, every fork on a local harness falls back to the rebuild path from [Arbitrary-message fork with rebuilt native context](../../implemented/feature/2026-12-26-arbitrary-message-fork-with-rebuild.md): the child session is published with zero `agent_session_context` rows. Opening the child immediately renders a same-agent `ContextHandoffDivider` (for example `Google Antigravity → Google Antigravity`), and the first turn starts a brand-new native session seeded with lossy reference history (1,500-character tool output truncation, 256-character error truncation, and no native compaction state).

## Current behavior and evidence

| Harness (`runtimeKind` / `protocol`) | Native protocol capability (verified) | Current Cherry Studio behavior |
| --- | --- | --- |
| Built-in `pi-durable` | `tx.forkConversation` at any entry checkpoint | Native fork + native edit-and-resend supported. |
| Built-in `claude-code` | `sdk.forkSession` up to `messageUuid` | Native fork + native edit-and-resend supported. |
| `local` / `claude` | Same Claude JSONL store and `sdk.forkSession` up to `messageUuid` | `LocalClaudeConnection` extends `ClaudeSdkConnection`, which builds `ClaudeForkCheckpoint`, but `LocalClaudeConnection.completedTurn()` drops the `event` parameter (`forkAnchor`) and `LocalRuntimeDriver` has no `fork` / `isForkCheckpoint`. |
| `local` / `codex` | `codex app-server` `thread/fork` accepts `threadId`, inclusive `lastTurnId`, `beforeTurnId`, `cwd`, and `excludeTurns: true` (0.145+) | `packages/agent-runtime-codex` defines `ThreadForkParams` and calls `thread/fork` for `/fork`, but `CodexSession` does not emit `turnId` on `finished`, `CodexSessionHost` emits no `forkAnchor`, and `codexDriver` has no `fork`. |
| `local` / `acp` (e.g. `antigravity-acp`, `kiro`, `opencode`, `kimi`, `trae`) | `@agentclientprotocol/sdk` v1 defines `session/fork`, `agentCapabilities.sessionCapabilities.fork`, capability-gated `additionalDirectories` / `systemPrompt`, and unstable Session Cursors (`cursor_update` → `cursorId`). Live probes confirm 13 installed ACP CLIs advertise `sessionCapabilities.fork` (including `agy acp` 1.6.5 with `additionalDirectories` and `kiro-cli acp --agent-engine v3` with `fork._meta.kiro.messageId: true`). | `packages/agent-runtime-acp` does not expose `session/fork`, `AcpConnection` emits no `forkAnchor`, and `acpDriver` has no `fork`. |
| `local` / `grok-build` (ACP) | Live probe of `grok 2.0.9`: `grok agent stdio` omits `sessionCapabilities.fork` and returns `-32601 Method not found` for `session/fork`. CLI probe of `grok --resume <id> --fork-session` launches the interactive TUI without a prompt, rejects `--session-id` (`"Grok's background service does not support --session-id with --fork-session yet"`), rejects empty `-p`, and blocks on `--memory-flush`. | Rebuild fallback. Silent zero-turn CLI cloning is not viable today. |
| `local` / `cursor` (`@cursor/sdk@1.5.0`) | SDK exposes no native fork API. | Rebuild fallback. Merging Cursor SDK and Grok Build is explicitly out of scope and tracked separately. |

Existing overlapping decisions:

- **[Arbitrary-message fork with rebuilt native context](../../implemented/feature/2026-12-26-arbitrary-message-fork-with-rebuild.md) (partial extension — cross-linked):** Retains rebuild fallback for every boundary without a valid native fork path (failed/paused replies, user messages, legacy rows, non-head boundaries on head-only runtimes, unsupported runtimes, and native preparation fallbacks). This Spec extends native-first fork to `local` harnesses.
- **[Agent thread harness ownership](../../implemented/architecture/2026-12-02-agent-thread-harness-ownership.md) (preserved):** Preserves `agent_session_context` ownership (`runtimeKind: 'local'`, `localProviderId`, `nativeThreadId`, `status`, `handoffStatus`).
- **[Seamless session Agent switching](../../implemented/architecture/2026-12-06-seamless-session-agent-switching.md) (preserved):** Once native fork publishes an active `local` context for the child session, `planSessionTransitionTx` resolves `reuse` and `previewSessionTransition` returns `none`, eliminating the spurious same-agent `ContextHandoffDivider`.

## Bounded context and domain model

Three bounded contexts collaborate during a fork or edit-and-resend:

1. **Product Fork Orchestrator** (`AgentSessionForkOperations`, `AgentSessionForkService`, `historyActions.ts`):
   - Owns transactional prefix reading, context grouping, fork boundary resolution, workspace copy/provisioning, fork resource journaling, and atomic SQLite publication.
   - Remains harness-agnostic, adding one domain distinction on native checkpoints and fork results: **fork boundary scope**:
     - `turn-bounded`: runtime natively truncates history at the checkpoint's turn/message identity (`pi-durable`, `claude-code`, `local/claude`, `local/codex`, and `local/acp` checkpoints carrying a post-assistant ACP `cursorId` or Kiro v3 `turnForkMeta`). Safe for arbitrary historical turns, edit-and-resend, and concurrent source appends after the boundary.
     - `head-only`: runtime clones only the live tail of the native session (`local/acp` checkpoints without `cursorId` or `turnForkMeta`). Safe **only** when the selected boundary is the exclusive native tail of that `sourceContextId` and no turn is admitted to that context concurrently.
2. **Local Runtime Fork Router** (`LocalRuntimeDriver`):
   - Owns `runtime: 'local'` checkpoint validation (`isForkCheckpoint(value, binding)`) and dispatches `fork(input)` to the protocol adapter matching the checkpoint's `protocol` (`claude`, `codex`, `acp`; `cursor` throws `runtime_unsupported`).
   - Resolves the owning agent's `LocalAgentConfiguration` via `sourceSessionId` / `localProviderId` so fork operations inherit the exact CLI binary, credentials, overlay home, and environment used at runtime.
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
- `packages/agent-runtime-codex` owns exposing `turnId` on `CodexSessionEvent['finished']` and `forkCodexThread` over `withManagementClient`.
- `packages/agent-runtime-acp` owns standard ACP wire behavior only: parsing raw `initialize` `sessionCapabilities.fork` (preserving opaque `fork._meta`), `additionalDirectories`, and `systemPrompt`; advertising `clientCapabilities.session.cursors: {}`; observing and consuming raw `cursor_update` frames (tracking forkable post-assistant cursors per turn); exposing capability-gated `agent.fork` and generic `AcpHarnessAdapter` extension hooks (`supportsTurnFork` / `validateForkRequest`) on both `AcpManagementAgent` and live `buildAcpRuntime` connections; and dropping transient updates for detached forked sessions.
- `packages/agent-runtime-kiro-acp` owns all Kiro-specific `_meta.kiro.messageId` logic: inspecting `forkCapabilities.meta.kiro.messageId` in `supportsTurnFork` / `validateForkRequest`, capturing `user_message_id_assigned` from `session_info_update._meta.kiro`, and exposing `{ kiro: { messageId } }` via `readTurnForkMeta()`.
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

| Scenario | Required behavior |
| --- | --- |
| Fork Local Claude at any settled turn or edit-and-resend | `LocalClaudeConnection` emits `local/claude` checkpoint; `localClaudeDriver.fork` reuses `forkClaudeSession` worker, remaps `runtime: 'local', protocol: 'claude'` checkpoints, publishes JSONL via `AgentSessionForkOperations.publish`, and commits active context. Crash before commit is cleaned by existing fork journal recovery. |
| Fork Codex at any settled turn or edit-and-resend | `CodexSessionHost` emits `local/codex` checkpoint with `{ threadId, turnId }`; `codexDriver.fork` calls `thread/fork({ threadId, lastTurnId, cwd: targetCwd, excludeTurns })` (unarchiving first if archived), remaps every checkpoint's `threadId` to the returned thread ID, and commits active context. |
| Fork ACP agent advertising `sessionCapabilities.fork` (e.g. Antigravity, Kiro v3) | When an idle live `AcpConnection` already owns `sessionId`, `acpDriver.fork` reuses its running channel via `tryForkLiveAcpSession` (avoiding cold spawn and short-circuiting unsupported agents without spawning); otherwise it falls back to `AcpManagement.forkSession`. Capability-gated `additionalDirectories` and `systemPrompt` are forwarded. Head-only checkpoints require exclusive tail + idle guard (`strictContextTail: true`); turn-bounded checkpoints (`cursorId` or Kiro v3 `turnForkMeta`) fork at any historical turn or edit-and-resend (`strictContextTail: false`). |
| Fork head-only ACP agent at non-head historical message or edit-and-resend | Tail guard detects messages on `sourceContextId` beyond the boundary (and `isHeadOnlyLocalForkCheckpoint` returns `true`); skips `session/fork` and falls back cleanly to rebuild. |
| Concurrent turn starts on source ACP session while `session/fork` is in flight | `commitTx` detects a new message on `sourceContextId` (`strictContextTail` check fails) and rejects with `AgentSessionForkError('history_changed')`, rolling back to rebuild fallback (or failing cleanly without publishing diverged history). |
| Fork ACP agent without `sessionCapabilities.fork` (e.g. Grok Build) or Cursor SDK | Adapter throws `AgentSessionForkError('runtime_unsupported')`; `AgentSessionForkOperations` falls back cleanly to rebuild. |
| External CLI binary missing, auth expired, rollout missing, or RPC error (`-32002`, `-32601`, `-32602`) | Adapter maps protocol/history errors to rebuild-fallback `AgentSessionForkError` reasons (`runtime_unsupported`, `history_missing`, `unsupported_checkpoint`); cancellation (`AbortSignal`), workspace provisioning failure, and source-change errors keep existing hard-failure + cleanup semantics. |
| Source session had older turns without checkpoints (pre-upgrade local history) | `resolveForkBoundary` returns `legacy_history`; rebuild fallback handles it transparently without error. |

## Falsifiable assumptions and revisit conditions

1. **Codex `thread/fork` preserves prior `turnId` values in the forked rollout** so remapping `{ threadId: newThreadId, turnId: old.turnId }` keeps ancestor checkpoints valid for subsequent child-of-child forks. *Revisit condition:* If a Codex release regenerates `turnId`s during `thread/fork`, query `thread/turns/list` on the forked thread to remap `turnId`s by index (or clear non-head ancestor checkpoints).
2. **`grok 2.0.9` cannot perform a silent zero-turn CLI session clone** (verified: `grok agent stdio` returns `-32601` for `session/fork`; CLI `--fork-session` launches TUI without a prompt, rejects `--session-id`, and rejects empty `-p`). *Revisit condition:* When `grok agent stdio` advertises `sessionCapabilities.fork` in ACP `initialize`, generic ACP native fork activates automatically with zero Grok-specific code.
3. **Standard ACP `session/fork` is head-only unless turn cursors or preset metadata are advertised:** Most ACP CLIs today (e.g. Antigravity, OpenCode, Kimi, TRAE) do not yet emit post-assistant `cursor_update` frames; Kiro v3 advertises `fork._meta.kiro.messageId: true`. *Revisit condition:* As more ACP CLIs ship Session Cursors (`cursor_update` with `capabilities.fork`), turn-bounded ACP fork and native edit-and-resend activate automatically with zero per-preset code; if Kiro v3 later guarantees stable cross-fork `userMessageId` preservation, remapped child checkpoints may retain `turnForkMeta`.
4. **Local Claude CLI shares the Claude JSONL project-directory storage layout** with built-in Claude Code. *Revisit condition:* If local Claude CLI diverges from `{configDir}/projects/{slug}/{sessionId}.jsonl`, fall back to SDK/CLI-mediated fork for `local/claude`.

## Alternatives considered

1. **Merge Cursor SDK and Grok Build now (following `t3code` PR #46363):** Rejected for this Spec. `@cursor/sdk@1.5.0` has no native fork API, so merging does not improve Grok fork capability while entangling credential migration (`XAI_API_KEY` / SuperGrok vs `CURSOR_API_KEY`), legacy Grok ACP history deprecation, and branding changes. Tracked as an independent product decision.
2. **Fork Grok via deferred CLI `--fork-session` on first child prompt:** Rejected. It breaks the synchronous child-context contract (child still has no `nativeThreadId` at fork time), conflicts with `grok agent stdio` ACP session management (`grok` rejects `--session-id` with `--fork-session`), and forces every child session through a separate CLI launch mode.
3. **Call ACP `session/fork` without a tail guard for historical messages:** Rejected. It silently copies turns after the fork boundary into the child's native context, violating product-vs-native history equivalence.
4. **Hide same-agent `ContextHandoffDivider` in the UI instead of implementing native fork:** Rejected. Hiding the divider masks real lossy truncation and compaction loss; implementing native fork solves the root cause while preserving honest handoff disclosure whenever rebuild genuinely occurs.

## Proposal

Deliver native fork across local harnesses in focused, independently testable layers:

1. **Runtime package primitives (`packages/agent-runtime-codex`, `packages/agent-runtime-acp`):**
   - Emit `turnId` on `CodexSessionEvent['finished']` in `packages/agent-runtime-codex/src/session.ts` and export `forkCodexThread` in `packages/agent-runtime-codex/src/launcher.ts` (calling `thread/fork` with `lastTurnId`, `cwd`, and `excludeTurns: true` on `atLeast(145)`, plus `thread/unarchive` retry on archived threads).
   - Expose capability-gated `fork` and standard `forkCapabilities` (with opaque `meta`) on `AcpAgent` (`packages/agent-runtime-acp/src/client.ts`, `host.ts`, `runtime.ts`) by inspecting raw `initialize` frames and raw `cursor_update` frames in the `TransformStream`, advertising `clientCapabilities.session.cursors: {}`, gating `additionalDirectories`/`systemPrompt`, and delegating vendor-specific `_meta` checks to `AcpHarnessAdapter` (`supportsTurnFork` / `validateForkRequest`). Keep all Kiro v3 `_meta.kiro.messageId` and `user_message_id_assigned` handling inside `packages/agent-runtime-kiro-acp/src/adapter.ts`.
2. **Local fork checkpoint & driver contract (`src/main/ai/runtime/localFork.ts`, `LocalRuntimeDriver.ts`, `AgentSessionForkOperations.ts`, `AgentSessionForkService.ts`):**
   - Define `LocalForkCheckpointSchema` discriminated union (`claude`, `codex`, `acp`) with `runtime: 'local'`, plus `isHeadOnlyForkCheckpoint` metadata and `strictContextTail` enforcement on `AgentSessionForkOperations` + `AgentSessionForkService`.
   - Extend `LocalConnection.finish` to accept optional `forkAnchor` so `CodexSessionHost` and `AcpConnection` emit checkpoints on successful turn completion; update `LocalClaudeConnection.completedTurn` to emit the `local/claude` checkpoint.
   - Implement `LocalRuntimeDriver.isForkCheckpoint` and `LocalRuntimeDriver.fork`, delegating to `localClaudeDriver.fork`, `codexDriver.fork`, and `acpDriver.fork`.
3. **Protocol adapters:**
   - `localClaudeDriver.fork`: adapt `local/claude` checkpoints to `forkClaudeSession` and remap returned checkpoints back to `runtime: 'local', protocol: 'claude'`.
   - `codexDriver.fork`: resolve Codex launch config for the source session's agent, call `forkCodexThread`, remap `threadId` across group checkpoints, and map protocol/missing-rollout errors to rebuild-fallback `AgentSessionForkError`.
   - `acpDriver.fork`: support both head-only (`strictContextTail: true`) and turn-bounded (`cursorId` / `turnForkMeta`, `strictContextTail: false`) checkpoints; reuse an idle live `AcpConnection` via `tryForkLiveAcpSession` and short-circuit offline when `AcpCapabilityCache` already recorded `fork: false` (`hasCachedAcpForkUnsupported`) before falling back to `AcpManagement.forkSession`; forward capability-gated `systemPrompt` and `additionalDirectories`; strip session-scoped `cursorId`/`turnForkMeta` on remapped child checkpoints; and map unsupported/missing-session errors to rebuild-fallback `AgentSessionForkError`.

## Compatibility and migration

- Zero SQLite schema migrations: `agent_session_context` and `agent_session_message` already store opaque `RuntimeForkAnchor` JSON and `runtimeKind: 'local'` contexts.
- Existing pre-upgrade local sessions without checkpoints continue to work via `legacy_history` → rebuild fallback.
- Existing `pi-durable` and `claude-code` fork/edit paths remain unchanged.
- Existing rebuild fallback for Cursor SDK, Grok Build ACP, non-head ACP forks, failed/paused replies, and user-message forks remains unchanged.

## Acceptance criteria

- AC1 — `LocalClaudeConnection` emits a validated `local/claude` checkpoint on successful turns, and `LocalRuntimeDriver` natively forks both session-head and earlier historical turns (including edit-and-resend) via `forkClaudeSession`, publishing an active `local` context with zero same-agent `ContextHandoffDivider` on the child (verification: unit)
- AC2 — `CodexSession` emits `turnId` on turn completion, `CodexSessionHost` persists a validated `local/codex` checkpoint, and `LocalRuntimeDriver` natively forks at head or any historical turn (including edit-and-resend) via `thread/fork` with `lastTurnId`, `cwd`, and `excludeTurns`, remapping checkpoints to the new thread ID and suppressing same-agent handoff preview on the child (verification: unit)
- AC3 — `@cherrystudio/agent-runtime-acp` exposes `agent.fork` only when `agentCapabilities.sessionCapabilities.fork != null`, forwards capability-gated `additionalDirectories`/`systemPrompt`/`cursorId`/`_meta`, `AcpConnection` persists `local/acp` checkpoints (capturing post-assistant `cursorId` and Kiro v3 `turnForkMeta` when emitted) and registers idle live connections for fast reuse via `tryForkLiveAcpSession`, and `LocalRuntimeDriver` natively forks both head-only ACP sessions (at exclusive head) and turn-bounded ACP sessions (at arbitrary historical turns and edit-and-resend) with zero same-agent `ContextHandoffDivider` on the child (verification: unit)
- AC4 — Forking a head-only ACP session at a non-head historical message, editing-and-resending a head-only ACP turn, or racing a concurrent turn on the source head-only ACP context during `session/fork` never publishes a diverged native context and cleanly falls back to rebuild (verification: unit)
- AC5 — Local harnesses without native fork support (ACP agents omitting `sessionCapabilities.fork` such as Grok Build, Cursor SDK, legacy local history without checkpoints, or native RPC failures reporting missing/corrupt/unsupported history) cleanly fall back to rebuild without breaking cancellation, source-change, or workspace cleanup errors (verification: unit)

## Risks

- **External ACP agent quirks on `session/fork` with a new `cwd`:** When forking into a newly provisioned git worktree or copied system workspace, some ACP agents may reject a `cwd` different from the source session or silently ignore it. Mitigation: pass `targetCwd` explicitly, map `-32602`/`-32002` rejections to rebuild fallback, and verify with Antigravity/fixture tests.
- **Orphan native sessions on post-RPC commit failure:** Unlike Claude JSONL file staging, `thread/fork` and `session/fork` mutate the external CLI's own store before SQLite `commitTx`. Mitigation: check tail/idle state before RPC, call `session.close()` on ACP management handles, and avoid attaching any half-committed context in SQLite on rollback.
- **Process startup latency during fork:** Spawning a short-lived `codex app-server` or `agy acp` management process adds startup latency compared to local file cloning. Mitigation: reuse an idle live `AcpConnection` over its existing stdio channel (`tryForkLiveAcpSession`) whenever available, honor `AbortSignal` cancellation throughout startup and RPC, and keep the existing management launch/timeout infrastructure (`30s` startup guard + coordinator) as fallback.
