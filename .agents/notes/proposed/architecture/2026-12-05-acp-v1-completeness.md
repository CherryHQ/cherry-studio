# Agent Note: ACP v1.35 completeness and protocol defect fixes

Status: proposed

English | [中文](2026-12-05-acp-v1-completeness.zh.md)

## Problem

Cherry Studio's [ACP v1 runtime adapter](../../implemented/architecture/2026-11-09-agent-runtime-acp-v1.md) and its desktop host (`AcpConnection`, `AcpManagement`, shared schemas, and renderer blocks) currently pin `@agentclientprotocol/sdk@2.4.0`. Upgrading the stable SDK to `2.12.1` (ACP v1.35) introduces protocol capabilities and message variants that the 6-layer ACP stack does not yet advertise, negotiate, route, or render, while code inspection of the current implementation also exposed correctness defects across layers:

1. **SDK lag**: `packages/agent-runtime-acp` and `packages/agent-runtime-pi-acp` pin `2.4.0`, lacking v1.35 types and helpers for auth terminal/logout, `elicitation/complete`, `compaction_summary_chunk`, `session/list` and `session/delete`, `systemPrompt`, `additionalDirectories`, `speed` and `model_config` config categories, `plan_update`/`plan_removed`, `subagent_update`/`session_message`/`session_message_chunk`, and `ToolCallContent.session`.
2. **`Projection` data loss and chunk spam**: `Projection` in `packages/agent-runtime-acp/src/projection.ts` merges `tool_call_update` via shallow object spread (`{ ...prev, ...update }`), letting `null`/`undefined` fields overwrite earlier values; emits redundant `tool-input-available` chunks on every update; and drops `resource` and `resource_link` blocks in `filePart`.
3. **`AcpConnection` state, filesystem, usage, session info, and refusal gaps**: `src/main/ai/runtime/acp/AcpConnection.ts` evaluates `session/request_permission` `params.toolCall` locally without merging it into `this.toolInputs` and the live timeline; skips `cwd` resolution in interactive `fs/read_text_file`, lacks a `line <= 0` guard on `fs/read_text_file`, and writes `fs/write_text_file` to raw `params.path` without creating parent directories; loses `content`/`diff` alongside `rawOutput` in projected tool results; emits static `revision: model` on `usage_update` without invalidating on model change; ignores `session_info_update` `title: null` clearing and `updatedAt`; and treats interactive `stopReason: 'refusal'` as a normal `success` turn downstream.
4. **Missing request-level cancellation**: `packages/agent-runtime-acp/src/client.ts` does not thread `AbortSignal` to `agent.request(...)` so aborted requests cannot emit outbound `$/cancel_request`.
5. **Auth, elicitation, compaction, and session-config omissions**: `initialize` omits `clientCapabilities.auth.terminal` and `logout()`; `acpAuthMethods` strips `AuthMethodTerminal` `description`/`args`/`env`; `elicitation/complete` is unhandled and URL elicitation is blocked during active chat sessions; `compaction_summary_chunk` is dropped; `session/list` and `session/delete` are unexposed; `systemPrompt` and `additionalDirectories` lack full validation/forwarding; `speed` and `model_config` categories are unclassified; and `readModels` attaches `effort` only to `activeModel`.
6. **Plans and subagents**: `clientCapabilities.plan` and `clientCapabilities.subagents` are not advertised; `AcpConnection` tracks only one `planPart`/`planId` and ignores `plan_update`/`plan_removed`; `runtime.ts` rejects child-session notifications as unowned sessions; and `AcpTool.tsx` falls back to raw JSON on `ToolCallContent` `type: "session"`.

This Spec defines the coordinated fixes across all 6 layers without modifying the implemented [ACP v1 runtime adapter](../../implemented/architecture/2026-11-09-agent-runtime-acp-v1.md) record until verification completes.

## Proposal

Apply the fixes across Cherry Studio's 6-layer ACP stack (`@agentclientprotocol/sdk`, low-level client/host/controls, runtime/projection/desktopUpdates, main `AcpConnection`/`AcpManagement`, `@shared/ai` schemas, and renderer components) while preserving existing runtime ownership boundaries.

### (a) SDK 2.4.0 to 2.12.1 upgrade

- Upgrade `@agentclientprotocol/sdk` from `2.4.0` to `2.12.1` in `packages/agent-runtime-acp/package.json` and `packages/agent-runtime-pi-acp/package.json` (and update the workspace lockfile).
- Continue importing exclusively from the stable `@agentclientprotocol/sdk` entrypoint; replace any local schema shims made redundant by `2.12.1` and adopt SDK-provided v1.35 schemas and constants.

### (b) Projection non-destructive merge, deduplication, and rich content

- **Non-destructive `tool_call_update` merge**: Replace `{ ...this.tools.get(update.toolCallId), ...update }` in `packages/agent-runtime-acp/src/projection.ts` with a field-preserving patch helper that skips `null` and `undefined` properties while updating defined fields and `sessionUpdate`.
- **Avoid duplicate `tool-input-available` emissions**: Track the last emitted `{ toolName, input }` per `toolCallId` in `Projection`. Emit `tool-input-available` only when a tool call is first observed or when `toolName` or `rawInput` actually changes, rather than repeating identical `tool-input-available` chunks on status-only or output updates.
- **Retain `resource` and `resource_link` blocks**: Extend `Projection.contentEvent` (rather than dropping non-image/audio blocks when `filePart` returns `undefined`) so `resource` and `resource_link` blocks are preserved in projected `RuntimeMessage.parts` (preserving URI, name, title, description, `mimeType`, and inline `text`/`blob`) in addition to `AcpNativeMessage.chunks`. Preserve `content`/`diff` alongside `rawOutput` in projected tool results.

### (c) AcpConnection protocol and host-callback fixes

- **Merge permission `params.toolCall` into tracked state and timeline**: In `AcpConnection.hostCallbacks().permission`, non-destructively merge `params.toolCall` (omitting `null`/`undefined` fields) with any existing `this.toolInputs.get(id)` entry, attach/detach referenced terminals, update `this.toolInputs`, and publish the merged `LocalAcpTool` to the timeline. Avoid overwriting a tracked tool's timeline state with raw `{ outcome }` when the ACP tool update stream owns completion.
- **Filesystem `cwd` resolution, parent directory creation, and `line <= 0` guard**:
  - Resolve `params.path` against the session `cwd` (`path.resolve(cwd, params.path)`) in both interactive and headless `readTextFile` and `writeTextFile` handlers, retaining headless workspace-containment enforcement.
  - In `readTextFile`, reject `params.line != null && params.line <= 0` with `acpHostError.invalidRequest(...)` instead of computing negative slice offsets or shifting `limit`.
  - In `writeTextFile`, write to the resolved `writePath` and invoke `await fs.mkdir(path.dirname(writePath), { recursive: true })` before `fs.writeFile`.
- **Preserve `content`/`diff` alongside `rawOutput`**: In `AcpConnection.publishTool`, `Projection`, and `LocalAcpTool`, retain both `content` (including `diff`, `content`, and `terminal` items plus `diffPaths`) and `rawOutput` when both exist, so `AcpTool.tsx` renders rich content and diffs alongside `rawOutput`.
- **`usage_update` monotonic revision invalidated on model change**: Replace static `revision: model` in `AcpConnection.liveEvents.usage` with a monotonic revision counter scoped by `modelRevision` that increments on each accepted `usage_update` and invalidates/resets context-usage readings whenever `activeModel` changes until fresh usage arrives.
- **`session_info_update` `title: null` clearing and `updatedAt`**: Update `desktopUpdates.ts` (`AcpDesktopEvents`) and `AcpConnection.ts` so `session_info_update` forwards `title` updates including `title: null` (clearing any agent-generated session title rather than ignoring `null`) and propagates `updatedAt`.
- **Interactive `refusal` stopReason handling**: Keep headless `stopReason === 'refusal'` failing with `local_agent.scheduled_refusal`, and handle interactive `stopReason === 'refusal'` explicitly in `AcpConnection.runPrompt` so partial output and `content-filter` semantics are preserved while surfacing a user-visible refusal outcome rather than silently completing as a normal `success` turn.

### (d) Outbound request cancellation in client.ts

- Thread an optional `{ signal?: AbortSignal }` parameter through `sendPrompt` and request-issuing methods in `packages/agent-runtime-acp/src/client.ts` (`create`, `load`, `resume`, `authenticate`, `setMode`, `setConfigOption`, `close`, `list`, `delete`, `logout`) into `agent.request(method, params, { signal })` so aborting an outbound request triggers SDK `$/cancel_request` emission without conflating it with session-level `session/cancel` in `interrupt`.

### (e) Auth terminal capabilities, metadata, and logout

- Advertise `clientCapabilities.auth.terminal` in `connectAcpClient.initialize()` when the caller/host supports terminal authentication.
- Update `acpAuthMethods(response)` in `client.ts` and `LocalAgentAuthMethodSchema` in `src/shared/ai/localAgent.ts` to preserve `AuthMethodTerminal` `description`, `args`, and `env` fields alongside `id`, `name`, and `type`.
- Expose `logout()` on `AcpAgent` (`client.ts`), `AcpManagementAgent` (`host.ts`), and `AcpRuntime`/`AcpManagement` gated by `agentCapabilities?.auth?.logout`.

### (f) Elicitation and compaction

- **`elicitation/complete` notification**: Register `methods.client.elicitation.complete` in `client.ts` and route it through `runtime.ts` and `desktopUpdates.ts` to `AcpConnection` so pending URL elicitation waiters settle/clean up when completion arrives.
- **Session-scoped URL elicitation during active chat**: Allow `CreateElicitationRequest.isUrl(params)` in `client.ts`, `runtime.ts`, and `AcpConnection.ts` when `sessionId` targets an active interactive session and a host URL confirmation callback is provided (bound to the session/request `AbortSignal`), rejecting unconfigured hosts and `headless` runs with `RequestError.invalidParams` / `acpHostError.invalidRequest`.
- **`compaction_summary_chunk` accumulation and forwarding**: Accumulate `compaction_summary_chunk` content per compaction ID in `desktopUpdates.ts` and `Projection` instead of dropping it, and forward the accumulated summary alongside `compaction_update` / `compaction-complete` into `AcpConnection` and `Projection`.

### (g) Session lifecycle, launch fields, config categories, and readModels

- **Negotiated `session/list` and `session/delete`**: Expose `list` and `delete` operations in `client.ts` (`AcpAgent`) and `runtime.ts` (`AcpRuntime` / desktop initialize return value), strictly gated by `agentCapabilities?.sessionCapabilities?.list` and `agentCapabilities?.sessionCapabilities?.delete`.
- **`systemPrompt` and `additionalDirectories` end-to-end**: Support `systemPrompt` and `additionalDirectories` across `NewSessionRequest`, `LoadSessionRequest`, `ResumeSessionRequest`, `runtime.ts` (`validateConfiguration`), and `AcpConnection`. Validate `systemPrompt` against `agentCapabilities?.sessionCapabilities?.systemPrompt` and `additionalDirectories` against `agentCapabilities?.sessionCapabilities?.additionalDirectories`, failing explicitly when unadvertised.
- **`speed` and `model_config` config categories**: Recognize `speed` and `model_config` in `configuration.ts`, `client.ts`, `AcpConnection.readConfigOptions`, and `LocalAgentConfigOption` (`src/shared/ai/localAgent.ts`) so they pass through validation, selection, and UI option catalogs without misclassification.
- **`readModels` effort options consistency**: Update `connectAcpManagementStdio`'s `readModels` in `packages/agent-runtime-acp/src/host.ts` so extracted session effort options (and `defaultValue` when available) are attached consistently across catalog models rather than only on `model.id === activeModel?.id`, and align `readModelCatalog` and fallback session-probe results.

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

- **Import `/unstable` or hand-copy ACP v1.35 types while staying on SDK 2.4.0**: Rejected because SDK `2.12.1` stabilizes the required schemas, request methods, and `AbortSignal` cancellation support on the default entrypoint without diverging from upstream validation.
- **Patch only `AcpConnection` without fixing `Projection` and `client.ts`**: Rejected because replay/archive consumers of `createAcpRuntime` would keep dropping `resource`/`resource_link` blocks, corrupting partial `tool_call_update` patches, spamming `tool-input-available`, and dropping child-session traffic.
- **Collapse multiple `plan_update` payloads into one global `planPart` slot**: Rejected because ACP v1.35 keys concurrent plans by `planId` and supports `plan_removed` and `markdown` content.

## Acceptance criteria

- AC1 — `@agentclientprotocol/sdk` upgraded to `2.12.1` across ACP packages; build, typecheck, and existing v1 tests pass. (verification: unit)
- AC2 — `Projection` merges `tool_call_update` without erasing existing fields on `null`/`undefined`, avoids redundant duplicate `tool-input-available` emissions, and retains `resource`/`resource_link` content blocks. (verification: unit)
- AC3 — `AcpConnection` merges `params.toolCall` from `session/request_permission` into tracked tool state, resolves `fs/read_text_file` and `fs/write_text_file` against `cwd` (creating parent directories on write and guarding `line <= 0`), preserves `content`/`diff` alongside `rawOutput`, updates `usage_update` with a monotonic revision invalidated on model change, and handles `session_info_update` `title: null` and `updatedAt`. (verification: unit)
- AC4 — `client.ts` threads `AbortSignal` to `agent.request(...)` so aborted requests emit outbound `$/cancel_request`. (verification: unit)
- AC5 — `initialize` advertises `clientCapabilities.auth.terminal` when supported, `acpAuthMethods` preserves `AuthMethodTerminal` `description`/`args`/`env`, and `logout()` is exposed when `agentCapabilities.auth.logout` is advertised. (verification: unit)
- AC6 — `elicitation/complete` notification is handled and session-scoped URL elicitation is supported during active chat sessions when a confirmation host callback is provided. (verification: unit)
- AC7 — `compaction_summary_chunk` is accumulated/forwarded alongside `compaction_update` instead of dropped. (verification: unit)
- AC8 — Negotiated `session/list` and `session/delete` are exposed in `client.ts` and `runtime.ts` gated by `sessionCapabilities.list` and `sessionCapabilities.delete`. (verification: unit)
- AC9 — `systemPrompt` and `additionalDirectories` are supported end-to-end when advertised, `speed` and `model_config` config categories are recognized, and `readModels` attaches effort options consistently. (verification: unit)
- AC10 — `clientCapabilities.plan: {}` is advertised; `plan_update` (`items` and `markdown` keyed by `planId`) and `plan_removed` manage multiple plans cleanly in runtime, `AcpConnection`, and renderer. (verification: unit, renderer)
- AC11 — `clientCapabilities.subagents: {}` is advertised; `subagent_update`, `session_message`, `session_message_chunk`, and child-session routing in `runtime.ts` work without dropping child traffic, and `ToolCallContent` `type: "session"` is rendered in `AcpTool.tsx`. (verification: unit, renderer)
- AC12 — Docs and Agent Note gates pass (`pnpm docs:check` and `pnpm agent-notes:check-transition --base acp-v1/spec`). (verification: docs gate)

## Risks

- **SDK 2.12.1 type tightening**: Upgrading from `2.4.0` to `2.12.1` expands `SessionUpdate`, `ToolCallContent`, `ConfigOption`, and `AuthMethod` unions; exhaustive switches and downstream harness packages (`agent-runtime-*-acp`) may require coordinated updates during AC1.
- **Provisional setup routing with subagents**: Child sessions created or emitting updates during setup or concurrently with parent turns must not pollute parent provisional setup buffers or trigger spurious unowned-session errors.
- **Interactive refusal and URL elicitation UX**: Surfacing interactive `refusal` errors or in-session URL confirmation dialogs must preserve streamed partial output and respect turn/session cancellation signals without breaking unattended (`headless`) safety denials.
- **Relative `cwd` resolution**: Resolving all `fs/read_text_file` and `fs/write_text_file` paths against `cwd` and creating parent directories changes behavior for agents that previously relied on host process working directory; existing `AcpConnection` tests must be audited and updated where needed.
