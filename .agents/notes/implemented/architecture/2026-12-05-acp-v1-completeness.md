# Agent Note: ACP v1.35 completeness and protocol defect fixes

Status: implemented

English | [中文](2026-12-05-acp-v1-completeness.zh.md)

## Problem

Prior to this change, Cherry Studio's [ACP v1 runtime adapter](2026-11-09-agent-runtime-acp-v1.md) and its desktop host (`AcpConnection`, `AcpManagement`, shared schemas, and renderer blocks) pinned `@agentclientprotocol/sdk@2.4.0`. Upgrading the stable SDK to `2.12.1` (ACP v1.35) introduced protocol capabilities and message variants that the 6-layer ACP stack did not yet advertise, negotiate, route, or render, while inspection also identified correctness defects across layers:

1. **SDK lag**: `packages/agent-runtime-acp` and `packages/agent-runtime-pi-acp` pinned `2.4.0`, lacking v1.35 types and helpers for auth terminal/logout, `elicitation/complete`, `compaction_summary_chunk`, `session/list` and `session/delete`, `systemPrompt`, `additionalDirectories`, `speed` and `model_config` config categories, `plan_update`/`plan_removed`, `subagent_update`/`session_message`/`session_message_chunk`, and `ToolCallContent.session`.
2. **`Projection` data loss and chunk spam**: `Projection` in `packages/agent-runtime-acp/src/projection.ts` merged `tool_call_update` via shallow object spread (`{ ...prev, ...update }`), letting `null`/`undefined` fields overwrite earlier values; emitted redundant `tool-input-available` chunks on every update; and dropped `resource` and `resource_link` blocks in `filePart`.
3. **`AcpConnection` state, filesystem, usage, session info, and refusal gaps**: `src/main/ai/runtime/acp/AcpConnection.ts` evaluated `session/request_permission` `params.toolCall` locally without merging it into `this.toolInputs` and the live timeline; skipped `cwd` resolution in interactive `fs/read_text_file`, lacked a `line <= 0` guard on `fs/read_text_file`, and wrote `fs/write_text_file` to raw `params.path` without creating parent directories; dropped `content`/`diff` alongside `rawOutput` in projected tool results; emitted static `revision: model` on `usage_update` without invalidating on model change; ignored `session_info_update` `title: null` clearing and `updatedAt`; and treated interactive `stopReason: 'refusal'` as a normal `success` turn downstream.
4. **Missing request-level cancellation**: `packages/agent-runtime-acp/src/client.ts` did not thread `AbortSignal` to `agent.request(...)` so aborted requests could not emit outbound `$/cancel_request`.
5. **Auth, elicitation, compaction, and session-config omissions**: `initialize` omitted `clientCapabilities.auth.terminal` and `logout()`; `acpAuthMethods` stripped `AuthMethodTerminal` `description`/`args`/`env`; `elicitation/complete` was unhandled and URL elicitation was blocked during active chat sessions; `compaction_summary_chunk` was dropped; `session/list` and `session/delete` were unexposed; `systemPrompt` and `additionalDirectories` lacked full validation/forwarding; `speed` and `model_config` categories were unclassified; and `readModels` consistency needed verification.
6. **Plans and subagents**: `clientCapabilities.plan` and `clientCapabilities.subagents` were not advertised; `AcpConnection` tracked only one `planPart`/`planId` and ignored `plan_update`/`plan_removed`; `runtime.ts` rejected child-session notifications as unowned sessions; and `AcpTool.tsx` fell back to raw JSON on `ToolCallContent` `type: "session"`.

## Decision

We coordinate the fixes across all 6 layers of Cherry Studio's ACP stack (`@agentclientprotocol/sdk`, low-level client/host/controls, runtime/projection/desktopUpdates, main `AcpConnection`/`AcpManagement`, `@shared/ai` schemas, and renderer components) while preserving existing runtime ownership boundaries and leaving [the base ACP v1 architecture note](2026-11-09-agent-runtime-acp-v1.md) intact.

### (a) SDK 2.4.0 to 2.12.1 upgrade

- Upgrade `@agentclientprotocol/sdk` from `2.4.0` to `2.12.1` in `packages/agent-runtime-acp/package.json` and `packages/agent-runtime-pi-acp/package.json` and update `pnpm-lock.yaml`.
- Import exclusively from the stable `@agentclientprotocol/sdk` entrypoint, update exhaustive `SessionUpdate` handling in `desktopUpdates.ts`, and update `packages/agent-runtime-acp/README.md`.

### (b) Projection non-destructive merge, deduplication, and rich content

- **Non-destructive `tool_call_update` merge**: `Projection` in `packages/agent-runtime-acp/src/projection.ts` uses `mergeDefinedFields` instead of shallow spread so `null` and `undefined` properties never overwrite previously populated fields.
- **Deduplicated tool chunks**: `Projection` tracks `emittedToolInputs` and `emittedToolOutputs` by `toolCallId` so `tool-input-available` and terminal `tool-output-*` chunks emit only when tool name, input, or output changes.
- **Preserve `resource` and `resource_link` blocks**: `nonTextPart` projects `resource` and `resource_link` content blocks into `RuntimeMessage.parts` (preserving URIs, titles, descriptions, MIME types, and inline text/blob payloads) while retaining `content`/`diff` alongside `rawOutput`.

### (c) AcpConnection protocol and host-callback fixes

- **Merge permission `params.toolCall` into tracked state and timeline**: `AcpConnection` merges `params.toolCall` via `mergeAcpTool` and `applyToolContentTerminals` (for primary sessions), updates `toolInputs`, and publishes updates to the live timeline without clobbering tracked tool results.
- **Filesystem `cwd` resolution, parent directory creation, and `line <= 0` guard**: Interactive and headless `readTextFile`/`writeTextFile` handlers resolve paths against `cwd`, reject `line <= 0` via `acpHostError.invalidRequest`, and run `fs.mkdir(path.dirname(writePath), { recursive: true })` before writing.
- **Preserve `content`/`diff` alongside `rawOutput`**: `AcpConnection.publishTool` retains both `content` (`diff`/`content`/`terminal` and `diffPaths`) and `rawOutput` metadata when both exist.
- **Monotonic `usageRevision` invalidated on model change**: `AcpConnection` tracks a monotonic counter per model revision and invalidates prior usage state when the active model changes until fresh `usage_update` data arrives.
- **`session_info_update` `title: null` clearing and `updatedAt`**: `desktopUpdates.ts` exposes `sessionInfo` and `AcpConnection` propagates `title: null` clearing and `updatedAt`.
- **Interactive `refusal` stopReason handling**: `AcpConnection` preserves streamed output on interactive `stopReason === 'refusal'` while emitting a localized `local_agent.refusal` warning notice across all locale catalogs.

### (d) Outbound request cancellation in client.ts

- `packages/agent-runtime-acp/src/client.ts` threads optional `AbortSignal` via `requestOptions(signal)` (`{ cancellationSignal: signal }`) into `agent.request(...)` for outbound `$/cancel_request` support alongside session-level `interrupt`.

### (e) Auth terminal capabilities, metadata, and logout

- `connectAcpClient.initialize()` advertises `clientCapabilities.auth.terminal` when supported by desktop/management callers.
- `acpAuthMethods` in `client.ts` and `LocalAgentAuthMethodSchema` in `src/shared/ai/localAgent.ts` preserve `AuthMethodTerminal` `description`, `args`, and `env` fields.
- `logout()` is exposed on `client.ts`, `host.ts`, `runtime.ts`, `AcpConnection.ts`, and `AcpManagement.ts` gated by `agentCapabilities?.auth?.logout`.

### (f) Elicitation and compaction

- **Notification `elicitation/complete`**: `client.ts` registers `methods.client.elicitation.complete` and routes completion notifications through `runtime.ts` and `desktopUpdates.ts`.
- **Session-scoped URL elicitation during active chat**: `client.ts`, `runtime.ts`, and `AcpConnection.ts` allow `url` elicitation requests for active interactive sessions when a host URL confirmation callback is configured (bound to the request `AbortSignal`), rejecting unconfigured hosts or headless sessions cleanly.
- **`compaction_summary_chunk` accumulation**: `desktopUpdates.ts`, `AcpConnection.ts`, and `src/shared/ai/compaction.ts` accumulate `compaction_summary_chunk` text by `compactionId` across agent-initiated and `compact()` flows and forward the resulting `summary` to `CompactionAnchorData`.

### (g) Session lifecycle, launch fields, config categories, and readModels

- **Negotiated `session/list` and `session/delete`**: `client.ts` and `runtime.ts` expose `listSessions` and `deleteSession` gated by `agentCapabilities?.sessionCapabilities?.list` and `.delete`.
- **End-to-end `systemPrompt` and `additionalDirectories`**: `runtime.ts`, `client.ts`, `LocalRuntimeDriver.ts`, `acpDriver.ts`, `src/main/ai/runtime/types.ts`, and `AcpConnection.ts` validate and forward `systemPrompt` and `additionalDirectories` against session capabilities.
- **Recognized `speed` and `model_config` categories**: `permissionMode.ts`, `client.ts`, `AcpConnection.ts`, and `src/shared/ai/localAgent.ts` classify and forward `speed` and `model_config` config options accurately.
- **Scoped `readModels` effort behavior**: `connectAcpManagementStdio`'s `readModels` in `packages/agent-runtime-acp/src/host.ts` attaches session `thought_level` effort options strictly to the active model rather than leaking them onto unselected models.

### (h) Plans and subagents

- **Multi-plan lifecycle (`plan_update` and `plan_removed`)**: `client.ts` advertises `clientCapabilities.plan: {}`. `Projection`, `desktopUpdates.ts`, `AcpConnection.ts`, `src/shared/ai/localAgent.ts`, `messagePartLayouts.ts`, `messagePartPresentation.ts`, and `AgentPlanBlock.tsx` manage concurrent `planId`-keyed `items` and `markdown` plans as well as `plan_removed` tombstones alongside legacy `plan` updates.
- **Subagents and child-session routing**: `client.ts` advertises `clientCapabilities.subagents: {}`. `Projection`, `desktopUpdates.ts` (`Extract<SessionUpdate, { sessionUpdate: 'session_message' | 'session_message_chunk' }>`), `runtime.ts`, and `AcpConnection.ts` handle `subagent_update`, `session_message`, `session_message_chunk`, and child-session callback/notification routing without dropping child traffic or triggering unowned-session errors, while `AcpTool.tsx` renders `ToolCallContent` `type: "session"` entries cleanly.

## Alternatives considered

- **Import `/unstable` or hand-copy ACP v1.35 types while staying on SDK 2.4.0**: Rejected because SDK `2.12.1` stabilizes the required schemas, request methods, and `AbortSignal` cancellation support on the default entrypoint without diverging from upstream validation.
- **Patch only `AcpConnection` without fixing `Projection` and `client.ts`**: Rejected because replay/archive consumers of `createAcpRuntime` would keep dropping `resource`/`resource_link` blocks, corrupting partial `tool_call_update` patches, spamming `tool-input-available`, and dropping child-session traffic.
- **Collapse multiple `plan_update` payloads into one global `planPart` slot**: Rejected because ACP v1.35 keys concurrent plans by `planId` and supports `plan_removed` and `markdown` content.

## Consequences

- ACP clients and Cherry Studio desktop runtime speak full ACP v1.35 (`@agentclientprotocol/sdk@2.12.1`) across interactive, replay, management, and renderer layers with strict type exhaustiveness.
- Multi-plan state (`items` and `markdown`), child-session subagent routing, session-scoped URL elicitation, compaction summary chunks, request cancellation, and safe filesystem path handling are unified across runtime and UI layers without adding Electron dependencies to `@cherrystudio/agent-runtime-acp`.
- Unstable draft extensions (`session/fork`, `session/archive`, `session/status`, `auth/status`, `providers/*`, `proxy/*`) remain outside the v1.35 stable boundary until stabilized upstream.

## Verification

- AC1 — Upgraded `@agentclientprotocol/sdk` to `2.12.1` in `packages/agent-runtime-acp` and `packages/agent-runtime-pi-acp`; verified via `pnpm --filter @cherrystudio/agent-runtime-acp build && typecheck`, `agent-runtime-acp` Vitest (`runtime.test.ts`, `lifecycle.test.ts`, `desktopWire.test.ts`: 50/50 at SDK layer, 66/66 cumulative), `agent-runtime-pi-acp` (`bridge.test.ts`: 6/6), and `connections.test.ts` (229/229 at SDK layer).
- AC2 — Verified `Projection` non-destructive `tool_call_update` merge, chunk deduplication, and `resource`/`resource_link` projection via `pnpm test:agent-runtime-acp` (`runtime.test.ts`, `lifecycle.test.ts`, `desktopWire.test.ts`: 3 files, 66/66 passed).
- AC3 — Verified `AcpConnection` permission `toolCall` merge, `cwd` fs resolution/`line <= 0`/`mkdir`, `content`/`diff` + `rawOutput` preservation, monotonic `usageRevision` invalidation, `session_info_update`, and interactive `refusal` warning notices via `pnpm test:main` (`connections.test.ts` and `AgentSessionRuntimeService.projection.test.ts`: 2 files, 293/293 passed) and `pnpm i18n:check` (136774 translations passed).
- AC4 — Verified outbound `$/cancel_request` via `AbortSignal` threading in `packages/agent-runtime-acp/src/client.ts` with `packages/agent-runtime-acp/tests/desktopWire.test.ts` (3 files, 66/66 passed).
- AC5 — Verified `clientCapabilities.auth.terminal`, `AuthMethodTerminal` metadata preservation, and `agentCapabilities.auth.logout`-gated `logout()` via `runtime.test.ts` (66/66) and `connections.test.ts` (293/293).
- AC6 — Verified `elicitation/complete` notification handling and active-chat session-scoped URL elicitation via `runtime.test.ts` and `desktopWire.test.ts` (3 files, 66/66 passed).
- AC7 — Verified `compaction_summary_chunk` accumulation across agent-initiated and `compact()` flows via `desktopWire.test.ts`, `connections.test.ts`, and `CompactionAnchorBlock.test.tsx` (5/5 passed, part of 5 files / 87/87 renderer tests).
- AC8 — Verified negotiated `session/list` and `session/delete` gated by `sessionCapabilities.list` and `sessionCapabilities.delete` via `runtime.test.ts` and `desktopWire.test.ts` (3 files, 66/66 passed).
- AC9 — Verified `systemPrompt`/`additionalDirectories` negotiation, `speed`/`model_config` category guards, and `readModels` active-model `thought_level` effort scoping via `runtime.test.ts`, `desktopWire.test.ts`, `connections.test.ts`, `pnpm run typecheck:node`, and `pnpm run typecheck:web` (all exit 0).
- AC10 — Verified `clientCapabilities.plan: {}`, `plan_update` (`items` and `markdown`), and `plan_removed` across runtime, `AcpConnection`, and renderer via `runtime.test.ts` (66/66), `connections.test.ts` (293/293), `AgentPlanBlock.test.tsx` (2/2), and `messagePartLayouts.test.ts`.
- AC11 — Verified `clientCapabilities.subagents: {}`, `subagent_update`, `session_message`/`session_message_chunk`, child-session routing, and `AcpTool.tsx` session card rendering via `runtime.test.ts` (66/66), `connections.test.ts` (293/293), `AcpTool.test.tsx` (8/8), `ReportArtifacts.test.tsx` (39/39, 5 renderer files 87/87 passed), `oxlint --deny-warnings` (0 warnings/errors), and `eslint`.
- AC12 — Verified bilingual pairing and docs gates via `pnpm docs:check-pairing --write`, `pnpm docs:check` (all 7 checks passed across 1125 markdown files and 385 pairs), `git diff --check`, and `checkAgentNoteTransition` on `architecture/2026-12-05-acp-v1-completeness.md` (`errors: []`, matching `AC1`–`AC12`); whole-repo `pnpm agent-notes:check-transition --base acp-v1/spec` currently fails on pre-existing `main` duplicate `architecture/2026-11-13-command-approval-policy.md` (untouched).
