---
description: Operational checklist for adding an agent runtime via a capability descriptor and a main-process driver package
sources:
  - src/shared/ai/agentRuntimeCapabilities.ts
  - src/main/ai/runtime/types.ts
  - src/main/ai/runtime/registerDrivers.ts
---

# Adding an Agent Runtime

How to add another agent runtime alongside `claude-code` and `pi-durable`. For the
host/driver architecture itself (turn lifecycle, resume tokens, follow-up
queue) read [Agent Session Runtime](./agent-session-runtime.md) first — this
document is the operational checklist.

The host (`AgentSessionRuntimeService`) is type-agnostic: it dispatches on
`agent.type` through `runtimeDriverRegistry` and never branches on a concrete
runtime. Renderer UI is descriptor-driven: it reads
`AGENT_RUNTIME_CAPABILITIES[agent.type]` and never branches on a concrete
runtime either. Adding a runtime therefore means **one shared descriptor
entry plus one main-process driver package** — no host or renderer rewrites.

## What the compiler and tests enforce

Most registration points fail loudly if you miss them:

| Point | Enforced by |
|---|---|
| `AGENT_RUNTIME_CAPABILITIES` entry | `satisfies Record<AgentType, AgentRuntimeCapabilities>` — compile error on a missing key |
| Driver registration in `registerDrivers.ts` | `src/main/ai/runtime/__tests__/registerDrivers.test.ts` — every `AgentType` must resolve to a registered agent-session driver |
| Descriptor structural invariants | `src/shared/ai/__tests__/agentRuntimeCapabilities.test.ts` |
| i18n keys present and translated in all locales | `pnpm lint` in pull request CI |

The only registration points *nothing* enforces are the design rules at the
bottom of this document — read them.

## Step 1 — shared layer

1. **Extend the type.** Add the literal to `AGENT_TYPES` in
   `src/shared/data/api/schemas/agents.ts`. `AgentTypeSchema` and `AgentType`
   derive from that tuple; `src/shared/data/types/agent.ts` only re-exports the
   inferred type.

2. **Add the capability descriptor** in
   `src/shared/ai/agentRuntimeCapabilities.ts`. This single entry drives all
   generic renderer behavior — the runtime selector option, the
   permission-mode choices, whether the edit dialog shows model tiers / Soul /
   MCP / skills, the create-dialog defaults, builtin slash commands, and the model
   picker filter:

   - `permissionModes` — only modes the runtime actually honors. Don't list
     `plan` if the runtime has no plan mode.
   - `createDefaults.permissionMode` — choose from the runtime's actual trust
     roots and approval policy; see the permission rule below.
   - `isModelCompatible(provider, model)` — `provider` is `undefined` for
     orphan models (provider deleted / not yet loaded); decide fail-open vs
     fail-closed explicitly and say why in a comment. A runtime that needs
     provider endpoint config to drive the model must fail closed.
   - `nativeFollowUp` — true only when the connection implements `followUp()`. The composer then
     sends a message typed while the agent works at once, with the follow-up intent, instead of
     holding it in its window-local follow-up dock.
   - `transport` — a unique tag stamped on every tool part by your stream
     adapter (`providerMetadata.cherry.transport`); the renderer uses it to
     route tool parts to the right card renderer.
   - Runtime-native edit-dialog tools come from `src/shared/ai/agentNativeTools.ts`,
     filtered for the supplied platform. Omit the platform when resolving tool
     identities in historical messages. If the runtime ships its own
     tool set, define the descriptors in one shared module (pattern:
     `src/shared/ai/piBuiltinTools.ts`) carrying name, category, **and**
     approval default, and derive everything else from it. Cherry built-in plugin
     tools are listed separately in `src/shared/ai/builtinPluginTools.ts` and shared
     across runtimes.

3. **Add i18n keys** for the runtime option label (`labelKey`) and
   `agent.tools.builtin.<id>.*` entries for each builtin tool. Add the canonical English
   and Chinese reference values to `src/renderer/i18n/locales/{en-us,zh-cn}.json`, run
   `pnpm i18n:sync`, then translate every remaining locale manually or with an available
   translation tool. Finish with `pnpm lint`.

## Step 2 — main-process driver package

Create `src/main/ai/runtime/<name>/` implementing the contract in
`src/main/ai/runtime/types.ts`:

1. **Driver** (`AgentSessionRuntimeDriver`) — required members:
   - `type` (the `AgentType` literal)
   - `validateSession(session)` — throw if the session can't be served
     (missing workspace, agent, model, unusable provider). Must be
     **side-effect free**: it runs on every dispatch, so it must not consume
     API-key rotation, open connections, or write state.
   - `connect(input)` — build an `AgentRuntimeConnection`.
   - `workspaceRelocation`, when the runtime persists workspace-dependent history:
     own native validation and opaque checkpoint remapping here, stage artifacts through
     the host, and declare the artifact paths the runtime owns. See
     [Managed workspace relocation](./agent-session-runtime.md#managed-workspace-relocation).
   - Implement `canReadDelegatedAttachments(sessionId, agent)` only if the
     runtime can enforce the handed-off file and current tool restrictions.
     Main passes the effective session settings at admission and claim.
     Omission rejects attached work without affecting text-only delegation.
   - Optional desktop history: implement `fork` and a synchronous, side-effect-free
     `isForkCheckpoint(value)` using the adapter's native checkpoint schema. Message
     listing uses this predicate without loading the SDK, opening storage or starting
     execution. The fork operation still verifies native history before publication.
   - A driver can use `onSessionIdle` to prepare for its next command. Main invokes
     `recoverWork` after lifecycle initialization for work that survives a restart.
   - Drivers managing on-disk native storage implement optional scoped autoGC hooks
     (`reclaimDurableBackend` or `reclaimTranscript`) alongside `reclaimOrphanSessions` /
     `reclaimPurgedSessions`, routing every physical delete through `mintVerifiedStorageReclaim`
     and `unlinkVerifiedStorage` after confirming zero `pending`/`active` DB claims, no live
     connections, and no pending backup restore (see
     [Agent Session Architecture](./agent-session-architecture.md#cross-harness-switching-and-scoped-autogc)).

2. **Connection** (`AgentRuntimeConnection`) — required members:
   - `events` — an `AsyncIterable<AgentRuntimeEvent>`. Use `message-projection` to
     establish or reconcile native messages and `NativePartUpdate` for live text,
     reasoning and tool results. Emit `message-metadata` for turn statistics,
     `data-retry` for model retries and `tool-input-available` for a tool input
     surfaced before approval. A `tool-approval-request` carries the full request
     so the host can present it in the stream or in a separate message.
     Emit `resume-token` when a recovery handle becomes available. Close each
     turn with `turn-complete`, set its status to `paused` for a native abort,
     or emit `error` on failure. Independently confirmed fork positions may use `run-checkpoint`,
     carrying the native context and stable product input ID. Main resolves the owning Run;
     emitting this evidence does not finish it or require the whole connection to become idle.
   - `send(input)` — deliver a user message; `input.systemReminder` marks a
     steer, wrap it with `wrapSteerReminder(...)`. Apply optional model-only
     `input.context` through ordinary input/attachment conversion with
     `withAgentContext` or `buildAgentUserContent`; keep native admission validation
     tied to the original message parts. The Session host owns history selection.
   - `reconcile(input)` — re-derive the desired connection state. Serialize concurrent
     calls per connection; hot-apply safe policy facts before returning `rebuild` for
     spawn-frozen differences, apply permission-mode changes even during an active turn
     (from its next tool call), and return `failed` when a live tightening cannot be applied
     so the host fails closed.
   - `close()` — seal admission, stop native production, await observation delivery and callbacks,
     flush committed archives, then detach and release. A failed final flush retains a retryable writer.
     Durable runtimes may preserve unfinished work.
   - Optional `contextId` identifies the bound product context. Expose it before controls
     that may precede the first native message so Main can attach them to the reserved reply.
   - Optional, with host fallbacks when omitted:
     - `isIdleForStop()` — synchronous, read-only probe. Return `true` only when safe to keep the connection warm
       without interrupting on user Stop. Main also requires no active host turn.
     - `interrupt()` — cancel foreground work for user Stop. The host then closes the
       connection unless it declares `retainOnStop`; a retained connection stays open and emits
       `stop-confirmed` after the stopped turn's terminal event. Keep this separate from durable
       shutdown and recovery.
     - `threadInput.steer.submit({ inputId, message })` binds native steering. Main saves the
       input's context before dispatch. Return explicit rejection only when the input was not
       admitted. A missing receipt keeps the original binding. Emit `steer-boundary` with input
       IDs once native placement is evidenced. The existing Run and reply keep ownership.
     - `threadInput.followUp` declares the queue's persistence and submits live follow-ups with
       the same input contract. The Composer sends directly to a durable queue. When native work
       places a follow-up, emit `run-started` after the preceding answer
       so the next input gets its own reply.
     - `compact()` runs a standalone idle-thread operation. Report success from the matching
       native outcome without creating a chat turn.
     - The runtime package exports its `RuntimeCommandCatalog`. The driver binds host inputs
       to offline lookup. Explicit activation refreshes a live catalog.
     - `executeCommand()` dispatches a catalog command before ordinary input admission.
       Return native acceptance or local feedback. Publish model output and completion through
       the receive-only reply's runtime events.
     - `retainWhileIdle` — keep an owned in-process runtime beyond the host idle TTL;
       explicit retirement and service shutdown still close it.
     - `background-work-state` — retain the connection while native background work exists.
       It does not determine product reply completion. `background-results` reports native triggering
       tool-call IDs whose child result or parent notification generation has not drained; only a
       confirmed empty set proves drainage. Publish these facts after their observed content.
       `autonomous-turn-state: started` carries `sourceToolCallIds` for a background notification.
       Main resumes the reply owning those calls; an independent native turn keeps its own reply.
       After reopen, `recoveredInputId` names a placed input that native recovery resumed; Main continues
       that input's reply. A projection's `inputs` maps native user messages to product input IDs, so
       committed answers rebuild a reply that never reached terminal persistence.
       Resident commands may retain the connection without holding a product reply open.
     - A child writer publishes its product archive through `childTimelines`. The
       desktop reads that archive directly and subscribes to live changes. An explicit
       `messageChild(contextId, text)` command opens its original execution owner.
       See [Pi Durable child projection](./agent-session-runtime.md#pi-durable-behavior-host).
       A connection with independent child writes also provides `drainChildWrites()`:
       after input admission drains, wait for native work, queued observation delivery and in-flight
       callbacks before the final archive flush. Keep the write boundary sealed until resume.
       Reject on a failed flush so backup cannot accept an unconfirmed boundary.
     - `getContextUsage()` — live context-window stats; without it the UI
       simply has no usage meter.
     - `compaction-start` / `compaction-complete` / `compaction-error`
       events if the runtime compacts its own history.

3. **System prompt adapter** — for Cherry-managed prompt runtimes, call the runtime-neutral
   `buildAgentPrompt()` from `src/main/ai/agents/prompt/buildAgentPrompt.ts`, then map its
   `{ base, append }` result into the SDK's native prompt representation. Pass references to callable tools and capability-gated citation guidance into the common materializer.
   Do not copy instruction precedence, built-in Agent fallback/provisioning, prompt-variable
   resolution, channel security, artifact reporting, or language guidance into the driver.
   Keep only native mechanics in the adapter: the SDK base prompt, cwd/project-context
   carrier, tool snippets, skills transport, and the representation of base/append.
   See [System prompt ownership](./agent-session-runtime.md#system-prompt-ownership).

4. **Content producer** — establish the native source in its execution context with
   `message-projection` before the first live update. Address text, reasoning and tool
   changes by source and block. Main owns durable part IDs and forwards changes to
   subscribers. Publish approval, usage and lifecycle controls independently.

5. **Register the driver** in `src/main/ai/runtime/registerDrivers.ts`
   (called from `AgentSessionRuntimeService.onInit`). Do **not** create a
   side-effect `register.ts` module — an unimported side-effect module is
   how pi's registration was silently lost in a merge.

6. **Path keys** — if the runtime needs disk state (config home, session
   files), add `feature.agents.<name>.*` keys to the path registry
   (`src/main/core/paths/`) instead of building paths ad hoc.

[Local CLI runtimes](./local-agent-runtime.md#ownership-and-routing) use native
configuration. Their drivers may supply a provider-free `getExecutionId(agent)`
(`undefined` makes the Agent unroutable). Set `sessionCostScope: 'native-session'`
when cumulative cost follows the connection's resume token.

## Step 3 — renderer

Usually **nothing**. Selector options, edit/create dialogs, slash commands,
model filtering, and transport routing all derive from the descriptor. The
known exceptions, only if you need them:

- Bespoke tool-card rendering: `src/renderer/components/chat/messages/tools/`
  keys card renderers by transport tag; a new runtime's tool parts render
  with the generic card until you add specific ones.

## Design rules (learned from the pi integration)

These are the choices nothing enforces:

- **Cherry prompt policy is runtime-neutral.** Every Cherry-managed prompt driver must consume
  `buildAgentPrompt()` rather than assembling its own Cherry policy. A runtime may
  supply native workspace/context mechanics, but it may not omit or fork instruction authority,
  built-in Agent resolution, channel security, citation/artifact guidance, or response language.
  Add common policy in the materializer and test that each driver carries it.
- **Runtime-native tool identity.** Keep the runtime's own tool names and
  casing everywhere (catalog ids, `disabledTools` write-back, approval
  lookups). Renaming to another runtime's convention corrupts policy lookups.
- **Approval defaults live with the tool descriptor.** One table carrying
  name + category + approval; a side lookup with a `?? 'auto'` fallback means
  a newly added tool silently becomes auto-approved (fail-open).
- **Credentials never enter runtime config.** If the runtime persists or
  interpolates its config (env expansion, `$VAR` syntax), write a placeholder
  and inject the real key at runtime through the SDK's auth API. Rotate keys
  when dispatching native requests, never during validation. Pi's native provider uses
  an internal gateway credential; the gateway resolves upstream credentials per model
  invocation. Subprocess runtimes may bind credentials per connection.
- **Fail-closed resource discovery, by trust class.** Do not let the runtime
  auto-import user-global resources or workspace **executable/code** resources
  (extensions, skills, prompt files) until Cherry has an explicit trust flow.
  Workspace **text** the user already vouched for by hand-picking the workspace
  (context files like `AGENTS.md`/`CLAUDE.md`) may load — pi does, matching the
  claude driver's `project` source. Draw the line at the trust class, not at
  "all workspace resources": widening the runtime's `no*` flags wholesale is the
  regression to guard against. See
  [pi driver resource boundary](./agent-session-runtime.md#pi-driver-resource-boundary)
  for the concrete enforcement pattern.
- **Bind the MCP call in Main.** Adapt the [host gate](./tool-approval.md#live-tool-access)
  to the SDK's permission protocol. A new adapter needs a reviewed import edge in
  `scripts/lint/restricted-syntax.mjs`. Exercise `tests/helpers/mcpApprovalCases.ts`
  and count actual dispatches after denial, cancellation and revocation.
- **Permission posture matches the shared policy.** Claude Code and Pi Durable use
  `auto` with the same [command policy](./tool-approval.md#shell-command-policy).
  A runtime must evaluate the whole invocation before starting any command, preserve forced
  denials across mode shortcuts, and route per-call asks through the root responder.
  Canonical file-root checks and independent tool guards remain separate requirements.
- **Resume tokens are opaque to the host but not to you.** Persist a stable
  runtime id as the resume handle and resolve it under the Cherry-owned session
  directory at open time; never persist absolute paths, because DB-stored paths
  pin that directory forever. Validate the handle before using it to locate a
  session file.

## Verification

- `pnpm test` — includes the registry-pairing and descriptor-invariant tests.
- `pnpm lint` — format, typecheck, and i18n checks.
- `pnpm build:check` for this broad cross-process change.
- Manual smoke: create an agent of the new type (selector shows the label),
  open a session, run a turn with a mutating tool (approval prompt
  appears), send a mid-turn follow-up (steers or queues according to the bound `threadInput` operations), restart the app and resume the session.
