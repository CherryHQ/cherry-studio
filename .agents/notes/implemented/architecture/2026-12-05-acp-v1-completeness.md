# Agent Note: ACP v1.35 completeness and protocol defect fixes

Status: implemented

English | [中文](2026-12-05-acp-v1-completeness.zh.md)

## Problem

Prior to this change, Cherry Studio's [ACP v1 runtime adapter](2026-11-09-agent-runtime-acp-v1.md) and its desktop host (`AcpConnection`, `AcpManagement`, shared schemas, and renderer blocks) pinned `@agentclientprotocol/sdk@2.4.0`. Upgrading the stable SDK to `2.12.1` (ACP v1.35) introduced protocol capabilities and message variants that the 6-layer ACP stack did not yet advertise, negotiate, route, or render, while inspection also identified correctness defects across layers:

1. **SDK lag and unwired stable protocol surfaces**: `packages/agent-runtime-acp` and `packages/agent-runtime-pi-acp` pinned `2.4.0`, lacking v1.35 types and helpers for auth terminal/logout, `elicitation/complete`, `compaction_summary_chunk`, `systemPrompt`, `additionalDirectories`, `speed` (generic string category branch) and `model_config` categories, `plan_update`/`plan_removed`, `subagent_update`/`session_message`/`session_message_chunk`, and `ToolCallContent.session`.
2. **`Projection` data loss and chunk spam**: `Projection` in `packages/agent-runtime-acp/src/projection.ts` merged `tool_call_update` via shallow object spread (`{ ...prev, ...update }`), letting `null`/`undefined` fields overwrite earlier values; emitted redundant `tool-input-available` chunks on every update; dropped `resource` and `resource_link` blocks in `filePart`; and overwrote prior `compaction_summary_chunk` metadata.
3. **`AcpConnection` state, filesystem, usage, session info, and refusal gaps**: `src/main/ai/runtime/acp/AcpConnection.ts` evaluated `session/request_permission` `params.toolCall` locally without merging it into `this.toolInputs` and the live timeline; lacked a `line <= 0` guard on `fs/read_text_file` and wrote `fs/write_text_file` without creating parent directories (on top of `main`'s `cwd` resolution `#26387` and read byte caps `#26390`); lost `content`/`diff` alongside `rawOutput` in projected tool results; dropped late terminal tool completions arriving after turn end; emitted static `revision: model` on `usage_update` without invalidating on model change; ignored `session_info_update` `title: null` clearing and `updatedAt`; and treated interactive `stopReason: 'refusal'` as a normal `success` turn downstream.
4. **Missing request-level cancellation**: `packages/agent-runtime-acp/src/client.ts` did not thread `AbortSignal` (`{ cancellationSignal: signal }`) into `agent.request(...)` so aborted requests could not emit outbound `$/cancel_request`.
5. **Auth, elicitation, compaction, and session-config omissions**: `initialize` lacked caller-configurable `authCapabilities` and `logout()`; `acpAuthMethods` stripped `AuthMethodTerminal` `description`/`args`/`env`; `elicitation/complete` was unhandled and URL elicitation was blocked during active chat sessions; `systemPrompt` and `additionalDirectories` lacked validation, prompt variable resolution, and forwarding; `speed` and `model_config` categories were unclassified; and `readModels` effort scoping needed coverage.
6. **Plans and subagents**: `clientCapabilities.plan` and `clientCapabilities.subagents` were not advertised; `AcpConnection` tracked only one `planPart`/`planId` and ignored `plan_update`/`plan_removed`; `runtime.ts` rejected child-session notifications as unowned sessions; and `AcpTool.tsx` fell back to raw JSON on `ToolCallContent` `type: "session"`.

## Decision

We coordinate the fixes across all 6 layers of Cherry Studio's ACP stack (`@agentclientprotocol/sdk`, low-level client/host/controls, runtime/projection/desktopUpdates, main `AcpConnection`/`AcpManagement`, `@shared/ai` schemas, and renderer components) while preserving existing runtime ownership boundaries and leaving [the base ACP v1 architecture note](2026-11-09-agent-runtime-acp-v1.md) intact.

### (a) SDK 2.4.0 to 2.12.1 upgrade

- Upgrade `@agentclientprotocol/sdk` from `2.4.0` to `2.12.1` in `packages/agent-runtime-acp/package.json` and `packages/agent-runtime-pi-acp/package.json` and update `pnpm-lock.yaml`.
- Import exclusively from the stable `@agentclientprotocol/sdk` entrypoint, update exhaustive `SessionUpdate` handling in `desktopUpdates.ts`, and update `packages/agent-runtime-acp/README.md`.

### (b) Projection non-destructive merge, deduplication, and rich content

- **Non-destructive `tool_call_update` merge**: `Projection` in `packages/agent-runtime-acp/src/projection.ts` uses `mergeDefinedFields` instead of shallow spread so `null` and `undefined` properties never overwrite previously populated fields.
- **Deduplicated tool chunks**: `Projection` tracks `emittedToolInputs` and `emittedToolOutputs` by `toolCallId` so `tool-input-available` and terminal `tool-output-*` chunks emit only when tool name, input, or output changes.
- **Preserve `resource` and `resource_link` blocks and `compaction_summary_chunk` metadata**: `nonTextPart` projects `resource` and `resource_link` content blocks into `RuntimeMessage.parts` with `providerMetadata.acp` source metadata while retaining `content`/`diff` alongside `rawOutput`, and `Projection` accumulates `compaction_summary_chunk` metadata alongside `compaction_update`.

### (c) AcpConnection protocol and host-callback fixes

- **Receive-order permission `params.toolCall` merge and late terminal tool completion**: `AcpConnection` merges `params.toolCall` once on receipt for primary sessions without clobbering concurrent `tool_call_update` edits, and keeps post-turn `lateTools` slots addressable for late terminal completions while the connection remains open.
- **Filesystem `cwd` resolution, parent directory creation, and `line <= 0` guard**: Building on `main`'s `cwd` resolution (`#26387`) and read byte caps (`#26390`), interactive and headless `readTextFile` handlers reject `line <= 0` via `acpHostError.invalidRequest`, and `writeTextFile` runs `fs.mkdir(path.dirname(writePath), { recursive: true })` before writing.
- **Preserve `content`/`diff` alongside `rawOutput`**: `AcpConnection.buildToolPart` retains both `content` (`diff`/`content`/`terminal` and `diffPaths`) and `rawOutput` metadata when both exist.
- **Monotonic `usageRevision` invalidated on model identity change**: `AcpConnection` tracks `contextUsageModel` and invalidates prior usage readings (emitting `status: 'unknown'`) whenever the discovered or switched active model differs until fresh `usage_update` data arrives.
- **`session_info_update` `title: null` clearing and `updatedAt`**: `desktopUpdates.ts`, `AcpConnection`, `AgentSessionService`, and `AgentSessionRuntimeService` clear generated titles on `title: null` (when not manually edited) and monotonically advance `lastActivityAt` on `updatedAt`.
- **Interactive `refusal` stopReason handling**: `AcpConnection` preserves streamed output on interactive `stopReason === 'refusal'` while emitting a localized `local_agent.refusal` warning notice across all locale catalogs.

### (d) Outbound request cancellation in client.ts

- `packages/agent-runtime-acp/src/client.ts` threads optional `AbortSignal` via `requestOptions(signal)` (`{ cancellationSignal: signal }`) into `agent.request(...)` for outbound `$/cancel_request` support alongside session-level `interrupt`.

### (e) Auth terminal capabilities, metadata, and logout

- `connectAcpClient.initialize()` accepts caller-supplied `authCapabilities`; interactive `AcpManagement` and non-headless `AcpConnection` handshakes advertise `auth.terminal: true` while generic headless/embedded callers omit it until they implement terminal launch.
- `acpAuthMethods` in `client.ts` and `LocalAgentAuthMethodSchema` in `src/shared/ai/localAgent.ts` distinguish standard `AuthMethodTerminal` (preserving `description`, `args`, and `env`) from legacy `_meta['terminal-auth']` (`legacy: true`).
- `open_terminal` (`login: { acpMethodId }`), `resolveAcpTerminalAuth` in `acpDriver.ts` / `AcpManagement.ts`, `openLocalAgentTerminal` in `localAgentCli.ts`, env-key validation in `CodeCliService.openTerminal`, and `LocalAgentDirectory` / `LocalAgentLogin` wire standard `AuthMethodTerminal` launch end-to-end (appending `method.args` to the resolved ACP launch and overriding env keys with `method.env`) while preserving `cliLogin`, legacy `_meta`, and `preset.loginArgs` fallbacks.
- `logout()` is exposed on `client.ts`, `host.ts`, `runtime.ts`, `AcpConnection.ts`, and `AcpManagement.ts` gated by `agentCapabilities?.auth?.logout`, and wired end-to-end through `LocalAgentModelCatalog.logout`, `acpDriver.logoutLocalAcp`, `LocalAgentAuthService.logout` (clearing persisted `localAccount`), IPC `ai.local_agents.logout`, and the signed-in menu in `LocalAgentLogin` / `LocalAgentDirectory`.

### (f) Elicitation and compaction

- **`elicitation/complete` notification**: `client.ts` registers `methods.client.elicitation.complete` and routes completion notifications through `runtime.ts` and `desktopUpdates.ts`.
- **Session-scoped URL elicitation during active chat**: `client.ts`, `runtime.ts`, and `AcpConnection.ts` allow `url` elicitation requests for active interactive sessions when a host URL confirmation callback is configured (bound to the request `AbortSignal`), rejecting unconfigured hosts or headless sessions cleanly (`docs/dev/references/ai/local-agent-runtime.md` updated to match).
- **`compaction_summary_chunk` alignment**: Upstream `main` (`#26309`) desktop compaction (`desktopUpdates.ts`, `AcpConnection.ts`, `compaction.ts`, `AgentSessionRuntimeService.ts`) is preserved cleanly without duplicate handlers, alongside `Projection` metadata accumulation for `compaction_summary_chunk`.

### (g) Launch options, config categories, and readModels

- **End-to-end `systemPrompt` and `additionalDirectories`**: `runtime.ts`, `LocalRuntimeDriver.ts` (resolving instructions via `replacePromptVariables`), `acpDriver.ts`, `src/main/ai/runtime/types.ts`, and `AcpConnection.ts` validate and forward supplied `systemPrompt` and `additionalDirectories` against `sessionCapabilities`, explicitly rejecting unadvertised options instead of dropping them.
- **Recognized `speed` and `model_config` categories**: `permissionMode.ts`, `client.ts`, `AcpConnection.ts`, and `src/shared/ai/localAgent.ts` classify and forward `speed` (accepted via SDK `2.12.1`'s generic `string` category branch) and `model_config` config options accurately.
- **Scoped `readModels` effort behavior**: `connectAcpManagementStdio`'s `readModels` in `packages/agent-runtime-acp/src/host.ts` attaches session `thought_level` effort options strictly to the active model rather than leaking them onto unselected models.

### (h) Plans and subagents

- **Multi-plan lifecycle (`plan_update` and `plan_removed`)**: `client.ts` advertises `clientCapabilities.plan: {}`. `Projection`, `desktopUpdates.ts`, `AcpConnection.ts`, `src/shared/ai/localAgent.ts`, `messagePartLayouts.ts`, `messagePartPresentation.ts`, and `AgentPlanBlock.tsx` manage concurrent `planId`-keyed `items` and `markdown` plans as well as `plan_removed` tombstones alongside legacy `plan` updates.
- **Subagents and child-session routing**: `client.ts` advertises `clientCapabilities.subagents: {}`. `Projection`, `desktopUpdates.ts` (`Extract<SessionUpdate, { sessionUpdate: 'session_message' | 'session_message_chunk' }>`, forwarding live background `subagentUpdate` while `ready`), `runtime.ts`, and `AcpConnection.ts` route `subagent_update`, `session_message`, `session_message_chunk` (coalescing mirrored outgoing/incoming views via `senderMessageId`/`recipientMessageId` and feeding Right Pane `prompt`/`summary` task events), and child `subagentUpdate` streams (thoughts, tool calls with `lastToolName`/`activeText`, `usage_update`, and text/media chunks, plus bounded pre-link buffering until `ToolCallContent.session` links `parentToolCallId`) into detached child `LocalSource` flows (`data-acp-session-message`, `data-acp-content`, `toolParentMetadata.ts`, `agentRightPaneProjection.ts`, and `AcpSessionMessageBlock.tsx`) as well as standalone root `session_message` cards, while `AcpTool.tsx` renders clickable `ToolCallContent` `type: "session"` navigation into the Right Pane Subagent Flow drawer and `AgentSessionDetailsSections.tsx` surfaces subagent summaries.

## Alternatives considered

- **Import `/unstable` or hand-copy ACP v1.35 types while staying on SDK 2.4.0**: Rejected because SDK `2.12.1` stabilizes the required schemas, request methods, and `AbortSignal` cancellation support on the default entrypoint without diverging from upstream validation.
- **Patch only `AcpConnection` without fixing `Projection` and `client.ts`**: Rejected because replay/archive consumers of `createAcpRuntime` would keep dropping `resource`/`resource_link` blocks, corrupting partial `tool_call_update` patches, spamming `tool-input-available`, and dropping child-session traffic.
- **Collapse multiple `plan_update` payloads into one global `planPart` slot**: Rejected because ACP v1.35 keys concurrent plans by `planId` and supports `plan_removed` and `markdown` content.
- **Implement unused ACP `session/list` and `session/delete` wrappers**: Rejected because Cherry Studio tracks sessions in SQLite (`AgentSessionService`) and has no host caller or purge-provider routing for ACP `session/list` or `session/delete`.

## Consequences

- ACP clients and Cherry Studio desktop runtime speak full ACP v1.35 (`@agentclientprotocol/sdk@2.12.1`) across interactive, replay, management, and renderer layers with strict type exhaustiveness.
- Multi-plan state (`items` and `markdown`), child-session subagent routing, session-scoped URL elicitation, compaction summary chunks, request cancellation, prompt variable resolution, safe filesystem path handling, and standard `AuthMethodTerminal` terminal login negotiation/launch are unified across runtime and UI layers without adding Electron dependencies to `@cherrystudio/agent-runtime-acp` or advertising unused `session/list`/`session/delete` surfaces.
- Unstable draft extensions (`session/fork`, `session/archive`, `session/status`, `auth/status`, `providers/*`, `proxy/*`) remain outside the v1.35 stable boundary until stabilized upstream.

## Verification

- AC1 — Upgraded `@agentclientprotocol/sdk` to `2.12.1` in `packages/agent-runtime-acp` and `packages/agent-runtime-pi-acp`; verified via `pnpm --filter @cherrystudio/agent-runtime-acp build && typecheck`, `pnpm --filter @cherrystudio/agent-runtime-qwen-acp build && typecheck`, `agent-runtime-acp` Vitest (`runtime.test.ts`, `lifecycle.test.ts`, `desktopWire.test.ts`: 3 files, 66/66 passed), `agent-runtime-pi-acp` (`bridge.test.ts`: 1 file, 7/7 passed), and `connections.test.ts`.
- AC2 — Verified `Projection` non-destructive `tool_call_update` merge, chunk deduplication, and `resource`/`resource_link` `providerMetadata.acp` projection via `pnpm test:agent-runtime-acp` (`runtime.test.ts`, `lifecycle.test.ts`, `desktopWire.test.ts`: 3 files, 66/66 passed).
- AC3 — Verified `AcpConnection` receive-order permission `toolCall` merge, late terminal tool completion, `line <= 0` invalid-request rejection and parent directory creation (with `#26387` and `#26390`), `content`/`diff` + `rawOutput` preservation, `contextUsageModel` invalidation on model discovery/switch, `session_info_update` DB title clearing & `lastActivityAt` updates, and interactive `refusal` warning notices via `pnpm test:main` (`connections.test.ts`, `AgentSessionRuntimeService.projection.test.ts`, `LocalAgent.test.ts`: 3 files, 315/315 passed) and `pnpm i18n:check` (138,070 translations passed).
- AC4 — Verified outbound `$/cancel_request` via `{ cancellationSignal: signal }` in `packages/agent-runtime-acp/src/client.ts` with `packages/agent-runtime-acp/tests/desktopWire.test.ts` (3 files, 66/66 passed).
- AC5 — Verified interactive `auth.terminal: true` negotiation (and headless omission), standard vs legacy `AuthMethodTerminal` metadata distinction, `openLocalAgentTerminal` `acpMethodId` + env-key security checks, `LocalAgentLogin` / `LocalAgentDirectory` terminal launch & `logout` UI, and `agentCapabilities.auth.logout`-gated `logout()` / `LocalAgentAuthService.logout` via `desktopWire.test.ts` (3 files, 67/67 passed), `connections.test.ts`, `LocalAgentAuthService.test.ts`, `CodeCliService.test.ts`, `launch.test.ts`, `LocalAgentLogin.test.tsx`, and `LocalAgentDirectory.test.tsx`.
- AC6 — Verified `elicitation/complete` notification handling, active-chat session-scoped URL elicitation confirmation/headless denial, and `docs/dev/references/ai/local-agent-runtime.md` alignment via `runtime.test.ts`, `desktopWire.test.ts`, `connections.test.ts`, and `pnpm docs:check`.
- AC7 — Verified `Projection` accumulation of `compaction_summary_chunk` metadata alongside `compaction_update` and preserved `#26309` desktop compaction behavior via `runtime.test.ts`, `desktopWire.test.ts` (3 files, 66/66 passed), `connections.test.ts`, and `CompactionAnchorBlock.test.tsx` (6/6 passed, part of 5 renderer files / 88/88 passed).
- AC8 — Verified `replacePromptVariables` resolution in `LocalRuntimeDriver` (`LocalAgent.test.ts`), explicit rejection of unadvertised `systemPrompt`/`additionalDirectories` in `AcpConnection` (`connections.test.ts`: 3 files, 315/315 passed), and `runtime.test.ts` (66/66).
- AC9 — Verified `speed` (generic string category branch) and `model_config` config categories plus active-model `readModels` `thought_level` effort scoping via `runtime.test.ts`, `desktopWire.test.ts`, `connections.test.ts`, `pnpm run typecheck:node`, and `pnpm run typecheck:web`.
- AC10 — Verified `clientCapabilities.plan: {}`, `plan_update` (`items` and `markdown`), and `plan_removed` across runtime, `AcpConnection`, and renderer via `runtime.test.ts` (66/66), `connections.test.ts` (315/315), `AgentPlanBlock.test.tsx` (2/2), and `messagePartLayouts.test.ts` (33/33).
- AC11 — Verified `clientCapabilities.subagents: {}`, `subagent_update`, `session_message`/`session_message_chunk`, live background `subagentUpdate` child flows, Right Pane summary/task attribution, and clickable `AcpTool.tsx` session flow navigation via `agent-runtime-acp` (`runtime.test.ts`, `lifecycle.test.ts`, `desktopWire.test.ts`: 3 files, 66/66 passed), `pnpm test:main` (`connections.test.ts`, `AgentSessionRuntimeService.projection.test.ts`, `LocalAgent.test.ts`: 3 files, 317/317 passed), `pnpm test:renderer` (`AcpSessionMessageBlock.test.tsx`, `AgentPlanBlock.test.tsx`, `messagePartLayouts.test.ts`, `AcpTool.test.tsx`, `agentRightPaneProjection.test.ts`, `AgentSessionDetailsSections.test.tsx`: 6 files, 120/120 passed), and `oxlint --deny-warnings` (0 warnings/errors across 20 changed files).
- AC12 — Verified bilingual pairing and docs gates via `pnpm docs:check-pairing --write`, `pnpm docs:check` (all 7 checks passed), `git diff --check`, and `checkAgentNoteTransition` on `architecture/2026-12-05-acp-v1-completeness.md` (`errors: []`, matching `AC1`–`AC12`); whole-repo `pnpm agent-notes:check-transition --base acp-v1/spec` fails only on pre-existing `main` duplicate `architecture/2026-11-13-command-approval-policy.md`.
