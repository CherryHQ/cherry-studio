# Agent Note: ACP v1.35 completeness and protocol defect fixes

Status: proposed

English | [中文](2026-12-05-acp-v1-completeness.zh.md)

## Problem

Cherry Studio's [ACP v1 runtime adapter](../../implemented/architecture/2026-11-09-agent-runtime-acp-v1.md) and its desktop host (`AcpConnection`, `AcpManagement`, shared schemas, and renderer blocks) currently pin `@agentclientprotocol/sdk@2.4.0`. Upgrading the stable SDK to `2.12.1` (ACP v1.35) introduces protocol capabilities and message variants that the ACP stack does not yet advertise, negotiate, route, or render, while inspection of the current implementation also exposed Cherry integration gaps for already-exported protocol surfaces and correctness defects across layers:

1. **SDK lag and unwired stable protocol surfaces**: `packages/agent-runtime-acp` and `packages/agent-runtime-pi-acp` pin `2.4.0`. While stable SDK `2.4.0` already exports `logout`, `elicitation/complete`, terminal auth metadata, `additionalDirectories`, `compaction_summary_chunk`, and `model_config`, upgrading to `2.12.1` additionally brings newly stabilized entrypoint support for `systemPrompt`, `plan_update`/`plan_removed`, `subagent_update`/`session_message`/`session_message_chunk`, and `ToolCallContent.session` (along with the generic string category branch accepting `speed`).
2. **`Projection` data loss and chunk spam**: `Projection` in `packages/agent-runtime-acp/src/projection.ts` merges `tool_call_update` via shallow object spread (`{ ...prev, ...update }`), letting `null`/`undefined` fields overwrite earlier values; emits redundant `tool-input-available` chunks on every update; drops `resource` and `resource_link` blocks in `filePart`; and needs regression verification that `compaction_summary_chunk` metadata is retained alongside `compaction_update`.
3. **`AcpConnection` state, filesystem, usage, session info, and refusal gaps**: `src/main/ai/runtime/acp/AcpConnection.ts` evaluates `session/request_permission` `params.toolCall` locally without merging it into `this.toolInputs` and the live timeline; lacks a `line <= 0` guard on `fs/read_text_file` and writes `fs/write_text_file` without creating parent directories (building on `main`'s existing `cwd` path resolution `#26387` and read byte caps `#26390`); loses `content`/`diff` alongside `rawOutput` in projected tool results; emits static `revision: model` on `usage_update` without invalidating on model change; ignores `session_info_update` `title: null` clearing and `updatedAt`; and treats interactive `stopReason: 'refusal'` as a normal `success` turn downstream.
4. **Missing request-level cancellation**: `packages/agent-runtime-acp/src/client.ts` does not thread `AbortSignal` to `agent.request(...)` so aborted requests cannot emit outbound `$/cancel_request`.
5. **Auth, elicitation, compaction, and session-config omissions**: `initialize` lacks caller-configurable `authCapabilities` (and Cherry must not advertise `auth.terminal: true` while terminal sign-in is unimplemented), while `logout()` is unexposed; `acpAuthMethods` strips `AuthMethodTerminal` `description`/`args`/`env`; `elicitation/complete` is unhandled and URL elicitation is blocked during active chat sessions; `compaction_summary_chunk` is dropped; `systemPrompt` and `additionalDirectories` lack full validation, template variable resolution, and forwarding; `speed` and `model_config` categories are unclassified; and `readModels` needs explicit coverage for active-model effort attachment.
6. **Plans and subagents**: `clientCapabilities.plan` and `clientCapabilities.subagents` are not advertised; `AcpConnection` tracks only one `planPart`/`planId` and ignores `plan_update`/`plan_removed`; `runtime.ts` rejects child-session notifications as unowned sessions; and `AcpTool.tsx` falls back to raw JSON on `ToolCallContent` `type: "session"`.

This Spec defines the coordinated fixes across the ACP stack without modifying the implemented [ACP v1 runtime adapter](../../implemented/architecture/2026-11-09-agent-runtime-acp-v1.md) record until verification completes.

## Proposal

Apply the fixes across Cherry Studio's ACP stack (`@agentclientprotocol/sdk`, low-level client/host/controls, runtime/projection/desktopUpdates, main `AcpConnection`/`AcpManagement`, `@shared/ai` schemas, and renderer components) while preserving existing runtime ownership boundaries.

### (a) SDK 2.4.0 to 2.12.1 upgrade

- Upgrade `@agentclientprotocol/sdk` from `2.4.0` to `2.12.1` in `packages/agent-runtime-acp/package.json` and `packages/agent-runtime-pi-acp/package.json` (and update the workspace lockfile).
- Continue importing exclusively from the stable `@agentclientprotocol/sdk` entrypoint; replace any local schema shims made redundant by `2.12.1` and adopt SDK-provided v1.35 schemas and constants.

### (b) Projection non-destructive merge, deduplication, and rich content

- **Non-destructive `tool_call_update` merge**: Replace `{ ...this.tools.get(update.toolCallId), ...update }` in `packages/agent-runtime-acp/src/projection.ts` with a field-preserving patch helper that skips `null` and `undefined` properties while updating defined fields and `sessionUpdate`.
- **Avoid duplicate `tool-input-available` emissions**: Track the last emitted `{ toolName, input }` per `toolCallId` in `Projection`. Emit `tool-input-available` only when a tool call is first observed or when `toolName` or `rawInput` actually changes, rather than repeating identical `tool-input-available` chunks on status-only or output updates.
- **Retain `resource` and `resource_link` blocks**: Extend `Projection.contentEvent` (rather than dropping non-image/audio blocks when `filePart` returns `undefined`) so `resource` and `resource_link` blocks are preserved in projected `RuntimeMessage.parts` (preserving URI, name, title, description, `mimeType`, and inline `text`/`blob`) in addition to `AcpNativeMessage.chunks`. Preserve `content`/`diff` alongside `rawOutput` in projected tool results.

### (c) AcpConnection protocol and host-callback fixes

- **Merge permission `params.toolCall` into tracked state and timeline**: In `AcpConnection.hostCallbacks().permission`, non-destructively merge `params.toolCall` (omitting `null`/`undefined` fields) once upon receipt with any existing `this.toolInputs.get(id)` entry, attach/detach referenced terminals, update `this.toolInputs`, and publish the merged `LocalAcpTool` to the timeline without overwriting mid-approval updates upon resolution. Avoid overwriting a tracked tool's timeline state with raw `{ outcome }` when the ACP tool update stream owns completion, and keep late terminal tool updates addressable on the original timeline slot after prompt completion.
- **Filesystem `line <= 0` guard and parent directory creation**:
  - Preserving `main`'s `cwd`-relative `path.resolve(cwd, params.path)` resolution (`#26387`) and read byte limits (`#26390`), reject `params.line != null && params.line <= 0` in `readTextFile` with `acpHostError.invalidRequest(...)` instead of computing negative slice offsets or shifting `limit`.
  - In `writeTextFile`, invoke `await fs.mkdir(path.dirname(targetPath), { recursive: true })` before `fs.writeFile`.
- **Preserve `content`/`diff` alongside `rawOutput`**: In `AcpConnection.publishTool`, `Projection`, and `LocalAcpTool`, retain both `content` (including `diff`, `content`, and `terminal` items plus `diffPaths`) and `rawOutput` when both exist, so `AcpTool.tsx` renders rich content and diffs alongside `rawOutput`.
- **`usage_update` monotonic revision invalidated on model change**: Replace static `revision: model` in `AcpConnection.liveEvents.usage` with a monotonic revision counter tracked against the confirmed usage reading's model identity that increments on each accepted `usage_update` and invalidates/resets prior context-usage readings whenever model discovery or model switching introduces a different active model until fresh usage arrives.
- **`session_info_update` `title: null` clearing and `updatedAt`**: Update `desktopUpdates.ts` (`AcpDesktopEvents`), `AcpConnection.ts`, `AgentSessionService.ts`, and `AgentSessionRuntimeService.ts` so `session_info_update` forwards `title: null` (clearing any auto-generated session title rather than ignoring `null`) and propagates `updatedAt` to session metadata.
- **Interactive `refusal` stopReason handling**: Keep headless `stopReason === 'refusal'` failing with `local_agent.scheduled_refusal`, and handle interactive `stopReason === 'refusal'` explicitly in `AcpConnection.runPrompt` so partial output and `content-filter` semantics are preserved while surfacing a user-visible refusal outcome rather than silently completing as a normal `success` turn.

### (d) Outbound request cancellation in client.ts

- Thread an optional `signal?: AbortSignal` parameter through `sendPrompt` and request-issuing methods in `packages/agent-runtime-acp/src/client.ts` (`initialize`, `create`, `load`, `resume`, `authenticate`, `setMode`, `setConfigOption`, `close`, `logout`) into `agent.request(method, params, { cancellationSignal: signal })` (the SDK `2.12.1` `jsonrpc.d.ts` cancellation option) so aborting an outbound request triggers SDK `$/cancel_request` emission without conflating it with session-level `session/cancel` in `interrupt`.

### (e) Auth terminal capabilities, metadata, and logout

- Support optional `authCapabilities` in `connectAcpClient.initialize()`, advertising `clientCapabilities.auth.terminal` only when a caller/host implements interactive terminal launch with the method's `args` and `env` (management and default desktop connections omit `auth.terminal: true` while `LocalAgentLogin` does not run terminal auth).
- Update `acpAuthMethods(response)` in `client.ts` and `LocalAgentAuthMethodSchema` in `src/shared/ai/localAgent.ts` to preserve `AuthMethodTerminal` `description`, `args`, and `env` fields alongside `id`, `name`, and `type`.
- Expose `logout()` on `AcpAgent` (`client.ts`), `AcpManagementAgent` (`host.ts`), and `AcpRuntime` gated by `agentCapabilities?.auth?.logout`.

### (f) Elicitation and compaction

- **`elicitation/complete` notification**: Register `methods.client.elicitation.complete` in `client.ts` and route it through `runtime.ts` and `desktopUpdates.ts` to `AcpConnection` so pending URL elicitation waiters settle/clean up when completion arrives.
- **Session-scoped URL elicitation during active chat**: Allow `CreateElicitationRequest.isUrl(params)` in `client.ts`, `runtime.ts`, and `AcpConnection.ts` when `sessionId` targets an active interactive session and a host URL confirmation callback is provided (bound to the session/request `AbortSignal`), rejecting unconfigured hosts and `headless` runs with `RequestError.invalidParams` / `acpHostError.invalidRequest`.
- **`compaction_summary_chunk` alignment**: Upstream `main` (`#26309`) already implements desktop `compaction_summary_chunk` accumulation, upsert `completed` handling, concurrent compaction summaries, and standalone `/compact` anchor persistence in `desktopUpdates.ts`, `AcpConnection.ts`, `compaction.ts`, and `AgentSessionRuntimeService.ts`; preserve that upstream behavior without duplicate desktop rewrites and verify `Projection`/replay retention of `compaction_summary_chunk` alongside `compaction_update`.

### (g) Launch options, config categories, and readModels

- **`systemPrompt` and `additionalDirectories` end-to-end**: Support `systemPrompt` (resolving prompt template variables in `LocalRuntimeDriver` per the agent prompt-layers contract) and `additionalDirectories` across `NewSessionRequest`, `LoadSessionRequest`, `ResumeSessionRequest`, `runtime.ts` (`validateConfiguration`), and `AcpConnection`. Reject supplied non-blank `systemPrompt` (including `override` on append-only peers) or non-empty `additionalDirectories` explicitly when unadvertised by `agentCapabilities?.sessionCapabilities` rather than silently dropping them.
- **`speed` and `model_config` config categories**: Recognize `speed` and `model_config` in `permissionMode.ts`, `client.ts`, `AcpConnection.readConfigOptions`, and `LocalAgentConfigOption` (`src/shared/ai/localAgent.ts`). Note that SDK `2.12.1` names `speed` explicitly only in its `/unstable` category declaration, while the stable entrypoint schema accepts `"speed"` via the generic `string` category branch.
- **`readModels` effort options scope**: Ensure `connectAcpManagementStdio`'s `readModels` in `packages/agent-runtime-acp/src/host.ts` attaches extracted session `thought_level` effort options strictly to the active model that supplied them without leaking them onto unselected models in the catalog.

### (h) Plans and subagents

- **Multi-plan lifecycle (`plan_update` and `plan_removed`)**:
  - Advertise `clientCapabilities.plan: {}` in `connectAcpClient.initialize()`.
  - Handle both `plan_update` (supporting structured `items` and optional `markdown`, keyed by `planId`) and `plan_removed` (keyed by `planId`) alongside legacy `plan` in `Projection`, `desktopUpdates.ts`, `AcpConnection`, `LocalAgentPlanSchema` / `CherryDataPartTypes['agent-plan']`, and renderer (`AgentPlanBlock.tsx` / `MessagePartsRenderer.tsx` / `messagePartLayouts.ts`).
  - Replace `AcpConnection`'s single `planId`/`planPart` fields with a `planId`-keyed map so multiple plans update independently, preserve `markdown`, and remove or finalize entries on `plan_removed`.
- **Subagents and child-session routing**:
  - Advertise `clientCapabilities.subagents: {}` in `connectAcpClient.initialize()`.
  - Handle `subagent_update`, `session_message`, and `session_message_chunk` in `Projection`, `desktopUpdates.ts`, `AcpConnection`, and `runtime.ts` (maintaining exhaustive `SessionUpdate` handling against SDK `2.12.1`).
  - Route child-session notifications in `runtime.ts` (keyed by child `sessionId` registered via `subagent_update` or parent tool links) to the owning parent session / child projection and emit `subagent.upsert` rather than reporting unowned-session errors and dropping child traffic.
  - Extend `AcpConnection` tool content forwarding and `AcpTool.tsx`'s `ContentSchema` to support `ToolCallContent` `{ type: 'session', ... }` so linked child sessions render cleanly in the tool card.

## Alternatives considered

- **Import `/unstable` or hand-copy ACP v1.35 types while staying on SDK 2.4.0**: Rejected because SDK `2.12.1` stabilizes the targeted `systemPrompt`, `plan_update`/`plan_removed`, `subagent_update`/`session_message*`, and `AbortSignal` (`cancellationSignal`) contracts on the default entrypoint while allowing `speed` via the stable generic string category branch.
- **Patch only `AcpConnection` without fixing `Projection` and `client.ts`**: Rejected because replay/archive consumers of `createAcpRuntime` would keep dropping `resource`/`resource_link` blocks, corrupting partial `tool_call_update` patches, spamming `tool-input-available`, and dropping child-session traffic.
- **Collapse multiple `plan_update` payloads into one global `planPart` slot**: Rejected because ACP v1.35 keys concurrent plans by `planId` and supports `plan_removed` and `markdown` content.
- **Implement unused ACP `session/list` and `session/delete` wrappers**: Rejected because Cherry Studio tracks sessions in SQLite (`AgentSessionService`) and has no host caller or purge-provider routing for ACP `session/list` or `session/delete`.

## Acceptance criteria

- AC1 — `@agentclientprotocol/sdk` upgraded to `2.12.1` across ACP packages; build, typecheck, and existing v1 tests pass. (verification: unit)
- AC2 — `Projection` merges `tool_call_update` without erasing existing fields on `null`/`undefined`, avoids redundant duplicate `tool-input-available` emissions, and retains `resource`/`resource_link` content blocks with source metadata. (verification: unit)
- AC3 — `AcpConnection` merges `params.toolCall` from `session/request_permission` once into tracked tool state, keeps late terminal tool updates addressable, rejects `line <= 0` in `fs/read_text_file` and creates parent directories in `fs/write_text_file` (on top of `main`'s `cwd` resolution `#26387` and byte caps `#26390`), preserves `content`/`diff` alongside `rawOutput`, invalidates `usage_update` against the active model identity, and propagates `session_info_update` `title: null` and `updatedAt` to session state. (verification: unit)
- AC4 — `client.ts` threads `AbortSignal` (`{ cancellationSignal: signal }`) to `agent.request(...)` so aborted requests emit outbound `$/cancel_request`. (verification: unit)
- AC5 — `initialize` advertises `clientCapabilities.auth.terminal` only when explicitly enabled by a supporting host (omitted by default management/desktop handshakes), `acpAuthMethods` preserves `AuthMethodTerminal` `description`/`args`/`env`, and `logout()` is exposed when `agentCapabilities.auth.logout` is advertised. (verification: unit)
- AC6 — `elicitation/complete` notification is handled and session-scoped URL elicitation is supported during active chat sessions when a confirmation host callback is provided. (verification: unit)
- AC7 — `compaction_summary_chunk` and `compaction_update` handling in `Projection` preserves compaction metadata alongside upstream `main`'s desktop compaction implementation (`#26309`) without regression. (verification: unit)
- AC8 — `systemPrompt` (with shared prompt-layer variable resolution) and `additionalDirectories` are validated against `sessionCapabilities` and forwarded end-to-end, failing explicitly when unadvertised. (verification: unit)
- AC9 — `speed` (accepted via SDK `2.12.1` generic string category branch) and `model_config` config categories are recognized, and `readModels` attaches session `thought_level` effort options strictly to the active model without leaking them onto unselected models. (verification: unit)
- AC10 — `clientCapabilities.plan: {}` is advertised; `plan_update` (`items` and `markdown` keyed by `planId`) and `plan_removed` manage multiple plans cleanly in runtime, `AcpConnection`, and renderer. (verification: unit, renderer)
- AC11 — `clientCapabilities.subagents: {}` is advertised; `subagent_update`, `session_message`, `session_message_chunk`, and child-session routing in `runtime.ts` work without dropping child traffic, and `AcpTool.tsx` renders `ToolCallContent` `type: "session"`. (verification: unit, renderer)
- AC12 — Docs and Agent Note gates pass (`pnpm docs:check` and direct transition validation against `acp-v1/spec`). (verification: docs gate)

## Risks

- **SDK 2.12.1 type tightening**: Upgrading from `2.4.0` to `2.12.1` expands `SessionUpdate`, `ToolCallContent`, `ConfigOption`, and `AuthMethod` unions; exhaustive switches and downstream harness packages (`agent-runtime-*-acp`) may require coordinated updates during AC1.
- **Provisional setup routing with subagents**: Child sessions created or emitting updates during setup or concurrently with parent turns must not pollute parent provisional setup buffers or trigger spurious unowned-session errors.
- **Interactive refusal and URL elicitation UX**: Surfacing interactive `refusal` errors or in-session URL confirmation dialogs must preserve streamed partial output and respect turn/session cancellation signals without breaking unattended (`headless`) safety denials.
- **Relative `cwd` resolution and launch capability rejection**: Resolving all `fs/read_text_file` and `fs/write_text_file` paths against `cwd`, rejecting `line <= 0`, and rejecting unadvertised `systemPrompt`/`additionalDirectories` fail fast instead of silently ignoring options or reading from process `cwd`.
