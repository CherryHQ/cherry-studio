# Agent Note: Local runtime ACP boundary encapsulation

Status: implemented

English | [中文](2026-12-07-local-runtime-acp-encapsulation.zh.md)

## Problem

ACP protocol details previously leaked out of `src/main/ai/runtime/acp/` across shared schemas, Main orchestration, remote-access projection, and Renderer UI components:

1. **Protocol-string capability branching and harness coupling**: Components such as [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx), [AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx), [LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx), [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx), and [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) checked `protocol === 'acp'` (or `=== 'acp' || === 'cursor'`) instead of reading declarative capabilities, and Renderer modules directly imported `@cherrystudio/agent-runtime-*-acp` packages or checked `presetId === 'antigravity-acp'`.
2. **Permission and auth policy leaks**: [localAgent](../../../../src/shared/ai/localAgent.ts) exported ACP sentinel IDs (`ACP_HOST_PERMISSION_MODE_ID`, `ACP_NATIVE_PLAN_VALUE`, `ACP_LAUNCH_BYPASS_VALUE`) consumed by [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts), [permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx), and [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts). Likewise, [LocalAgentAuthService](../../../../src/main/services/LocalAgentAuthService.ts), [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts), [ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts), and [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) branched on `protocol === 'acp'`, `acpMethodId`, and `'acp' | 'cli'`.
3. **Wire tool leakage**: [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) wrapped unknown ACP tools as `toolName: "ACP: ..."` with `input: { localAcpTool }`, forcing [messageProjection](../../../../src/shared/ai/messageProjection.ts), [interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts), [agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts), and Renderer tool/layout/artifact files to unwrap `localAcpTool` and strip `'ACP: '` prefixes.
4. **Protocol-named persisted UI parts**: [uiParts](../../../../src/shared/data/types/uiParts.ts) exposed `data-acp-content` and `data-acp-session-message` directly in the persistent message union and Renderer part switch.

Without a clear runtime boundary, every new local protocol or capability risked duplicating these ad hoc `acp` special cases across the stack. This complements [Desktop agent runtime capabilities](../../proposed/architecture/2026-11-26-desktop-agent-runtime-capabilities.md), [ACP v1.35 completeness](2026-12-05-acp-v1-completeness.md), and [ACP remote tool titles](../bug-fix/2026-12-04-acp-remote-tool-titles.md).

## Decision

ACP protocol details are encapsulated inside Main's ACP driver/runtime (`src/main/ai/runtime/acp/` and `packages/agent-runtime-acp`) and preset descriptors, with **zero SQLite migration** and **full wire compatibility for existing mobile remote-access clients**. All four tracks from Spec PR `#26669` ship together in a single implementation PR stacked on `#26669`:

### Layer Architecture and Dependency Rules

```mermaid
flowchart TB
  Renderer["Renderer UI (AgentChat / Composer / LocalAgentLogin / Tools & Blocks)"]
  Shared["Shared Contracts (src/shared/ai/* & src/shared/data/presets/*)"]
  MainOrch["Main Orchestration & Services (AgentSessionRuntimeService / LocalAgentAuthService / localAgentCli)"]
  Remote["Remote Access Boundary (src/main/services/remoteAccess/*)"]
  Driver["LocalRuntimeDriver & LocalRuntimeAdapter (src/main/ai/runtime/)"]
  AcpDriver["ACP Driver & AcpConnection (src/main/ai/runtime/acp/)"]

  Renderer --> Shared
  Renderer -. "IPC: ai.local_agents.*" .-> MainOrch
  MainOrch --> Driver
  MainOrch --> Shared
  Remote --> Shared
  Driver --> AcpDriver
  AcpDriver --> Shared
```

| Directory | Responsibility & Ownership | Forbidden Edges & Symbols |
| --- | --- | --- |
| `src/shared/ai/` | Protocol-neutral `LocalRuntimeCapabilities`, `ExternalToolPresentation`, persisted part normalizers, legacy read aliases | No `AcpConnection` or runtime-only permission policy synthesis helpers |
| `src/shared/data/presets/` | Browser-safe facade importing CLI descriptors and declaring capability, slash-command UI, and model hints | No Node process spawning or Main-only policy |
| `src/main/ai/runtime/` | `LocalRuntimeDriver`, `LocalRuntimeAdapter`, `AgentRuntimeConnection` protocol-neutral contracts | No ACP sentinel ID checks or `localAcpTool` construction outside `acp/` |
| `src/main/ai/runtime/acp/` | Only owner of `@cherrystudio/agent-runtime-acp*`, `acpPermissionPolicy`, ACP login/logout, tool ingress normalization | Does not mutate SQLite schemas or bypass `LocalConnection` |
| `src/main/ai/agentSession/` | Session lifecycle & permission orchestration via `LocalRuntimeDriver` and `AgentRuntimeConnection` | Never imports `src/main/ai/runtime/acp/*`, `protocol === 'acp'`, or `ACP_*` constants |
| `src/main/services/` | Auth/CLI orchestration (`LocalAgentAuthService`, `localAgentCli`) via `LocalRuntimeDriver` | Never imports `acpDriver` / `acpPresets` directly or checks `protocol !== 'acp'` |
| `src/main/services/remoteAccess/` | Projects both `ExternalToolPresentation` and legacy `localAcpTool` to mobile-compatible wire format | Never drops compatibility fields required by paired mobile clients |
| `src/renderer/` | Consumes `LocalRuntimeCapabilities`, `readExternalTool`, `readExternalContentPart`, `readAgentSessionMessagePart` | Never imports `@cherrystudio/agent-runtime-*-acp*`, checks `protocol === 'acp'`, or reads `ACP_*` constants |

### Type Derivation and Algebraic Closure Rules

Primary runtime capability, permission view, auth, external tool, and persisted part contracts enforce schema/value-first derivation and algebraic closure:

- **Schema/value-first derivation**: Canonical shared contracts (`LocalRuntimeCapabilitiesSchema`, `LocalAgentSlashCommandUiSchema`, `LocalAgentTerminalLoginSchema`, `ExternalToolPresentationSchema`, `ExternalContentPartDataSchema`, `AgentSessionMessagePartDataSchema`) live as Zod schemas or single-source `as const` descriptors and derive types via `z.infer<typeof ...>`, `.shape`/`.pick`, `Pick`/`Extract`, `ReturnType`, and `satisfies` rather than parallel hand-written interfaces.
- **Closed protocol registries (`Record<LocalAgentProtocol, ...>`)**: `PROTOCOL_CAPABILITIES` in [localAgents](../../../../src/shared/data/presets/localAgents.ts) and the synchronous/async adapter tables in [LocalRuntimeDriver](../../../../src/main/ai/runtime/LocalRuntimeDriver.ts) form total maps over `LocalAgentProtocol`.
- **Closed discriminated unions with exhaustive checks**: `LocalAgentTerminalLoginSchema` (`default` | `provider` | `terminal-method`), `LocalAgentLogin` flow dispatch (`'agent' | 'terminal' | 'cli'`), `slashCommandsTool` icon map (`Record<LocalAgentSlashCommandIcon, LucideIcon>`), and persisted part normalizers (`readExternalContentPart`, `readAgentSessionMessagePart`) narrow exhaustively with `satisfies never`.
- **Derived compatibility aliases**: `type LocalAcpTool = ExternalToolPresentation` and `'acp-content'` / `'acp-session-message'` part aliases in [uiParts](../../../../src/shared/data/types/uiParts.ts) derive directly from their canonical schemas/types.

### Capabilities Facade and Renderer Harness Decoupling

- `LocalRuntimeCapabilitiesSchema`, `PROTOCOL_CAPABILITIES`, and `LocalAgentSlashCommandUiSchema` live in [localAgents](../../../../src/shared/data/presets/localAgents.ts) and [localAgent](../../../../src/shared/ai/localAgent.ts) (`getLocalRuntimeCapabilities(presetId)`, `supportsPresetSubscriptionUsage`).
- `qwenModelId` moved to `@cherrystudio/agent-runtime-qwen-acp/cli`, and browser-safe gateway/model helpers (`LOCAL_CLI_MODEL_ENDPOINTS`, `formatLocalAgentGatewayModelAlias`, `extractLocalAgentGatewayModelAddress`) live in [localAgentModel](../../../../src/shared/ai/localAgentModel.ts) and [codeCliTools](../../../../src/shared/data/presets/codeCliTools.ts).
- [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx), [AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx), [LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx), [useLocalAgentModelSelection](../../../../src/renderer/hooks/agent/useLocalAgentModelSelection.ts), [modelSupport](../../../../src/renderer/services/codeCliConfig/modelSupport.ts), [slashCommandsTool](../../../../src/renderer/components/composer/tools/definitions/slashCommandsTool.tsx), and [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx) read declarative capabilities, facade helpers, and preset-declared slash-command UI metadata without protocol or preset hardcoding.

### Runtime-Owned Permission Policy and Unified Auth

- ACP sentinel constants and synthesis helpers (`ACP_HOST_PERMISSION_MODE_ID`, `ACP_NATIVE_PLAN_VALUE`, `ACP_LAUNCH_PERMISSION_ID`, `ACP_LAUNCH_BYPASS_VALUE`, `getAcpHostPermissionModeSelection`, `getAcpLaunchBypassArgs`, `getAcpLaunchPermission`, `getAcpNativePlanModes`, `buildAcpIdleSessionView`) live exclusively inside [acpPermissionPolicy](../../../../src/main/ai/runtime/acp/acpPermissionPolicy.ts).
- `LocalAgentSelection` carries protocol-neutral metadata (`hostManaged?: true`, `usesCanonicalLabel?: true`, `requiresReconnect?: true`), decoupling [permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx) and [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts).
- [LocalRuntimeDriver](../../../../src/main/ai/runtime/LocalRuntimeDriver.ts) exposes `buildLocalIdleSessionView`, `logoutLocalAgent`, `resolveLocalRuntimeTerminalAuth`, `resolveLocalRuntimeCliPolicy`, and `prepareLocalRuntimeCliLogin`; [AgentRuntimeConnection](../../../../src/main/ai/runtime/types.ts) exposes `applyPermissionMode?(mode)`, implemented by [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts). [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts), [LocalAgentAuthService](../../../../src/main/services/LocalAgentAuthService.ts), and [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts) delegate via driver/connection contracts.
- [ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts) and [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) use `LocalAgentTerminalLoginSchema` (`kind: 'default' | 'provider' | 'terminal-method'`) and `onTerminalMethodLogin`, eliminating `acpMethodId` and `'acp' | 'cli'`.

### External Tool Presentation and Persisted Part Contracts

- [externalTool](../../../../src/shared/ai/externalTool.ts) defines `ExternalToolPresentationSchema`, `readExternalTool(toolName, input)`, `patchExternalToolTerminalDelta(part, delta)`, schema-derived `extractExternalToolAskUserQuestion`, and `type LocalAcpTool = ExternalToolPresentation`. [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) emits clean unprefixed tool names (`'Write'`, `'Terminal'`, `'Open URL'`, `<name>`) with `input.externalTool`, while normalizing known semantic tools (`AskUserQuestion`, etc.) at ingress.
- [externalPart](../../../../src/shared/ai/externalPart.ts) defines `ExternalContentPartDataSchema` (`'data-external-content'`) and `AgentSessionMessagePartDataSchema` (`'data-agent-session-message'`) alongside `coalesceExternalContentBlocks` and exhaustive normalizers `readExternalContentPart` and `readAgentSessionMessagePart` that also accept derived read-only aliases `'data-acp-content'` and `'data-acp-session-message'`.
- Renderer components (`ExternalTool.tsx`, `ExternalContentBlock.tsx`, `AgentSessionMessageBlock.tsx`, `MessagePartsRenderer.tsx`, `messagePartLayouts.ts`, `messagePartPresentation.ts`, `toolParentMetadata.ts`, `chooseTool.tsx`, `toolResponse.ts`, `ToolBlockGroup.tsx`, `AgentToolCallCard.tsx`, `PermissionRequestComposer.tsx`, `ReportArtifacts.tsx`, `agentRightPaneProjection.ts`) and [messageProjection](../../../../src/shared/ai/messageProjection.ts) read solely through the canonical adapters. In subagent Right Pane flows (`buildAgentToolFlowProjection`), parent↔child `data-agent-session-message` / `data-acp-session-message` turns project into standard `role: 'user'` / `role: 'assistant'` `<MessageList>` entries matching Claude Code and Pi Durable, reserving `AgentSessionMessageBlock` for standalone/peer-to-peer messages.
- Remote Access (`formatRemoteExternalToolName` across [agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts), [interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts), and [agentJournal](../../../../src/main/services/remoteAccess/agentJournal.ts)) preserves the mobile paired-device wire format (`ACP: <caption>` heading and compatible tool/approval payloads) for both new and legacy records.

| Flow / Artifact | Historical Persisted Shape | New Persisted Shape | Shared Normalizer & Boundary | Mobile Remote-Access Wire |
| --- | --- | --- | --- | --- |
| Generic external tool | `ACP: <name>` + `input.localAcpTool` | `<name>` + `input.externalTool` | `readExternalTool` & `patchExternalToolTerminalDelta` | Preserves `ACP: <caption>` & `localAcpTool`-compatible view |
| Semantic question tool | `AskUserQuestion` or legacy `ACP:` | `AskUserQuestion` at ingress | `getCanonicalToolName` | `question` interaction schema |
| Rich media / resource part | `data-acp-content` | `data-external-content` | `readExternalContentPart` | Compatible part projection |
| Subagent message part | `data-acp-session-message` | `data-agent-session-message` | `readAgentSessionMessagePart` | Compatible part projection |

## Alternatives considered

- **SQLite data migration rewriting saved parts**: Rejected because mutating historical message JSON across existing databases adds upgrade risk, irreversible churn, and breaks downgrade safety when a thin read-boundary alias handles legacy records cleanly.
- **Changing the mobile paired-device wire schema alongside desktop refactoring**: Rejected because existing mobile clients expect the current `localAcpTool`-compatible caption and field limits; keeping the translation at `src/main/services/remoteAccess/` avoids a coordinated mobile protocol bump.
- **Capabilities + Auth/Permission only (leaving `localAcpTool` and `data-acp-*` in place)**: Rejected because full end-to-end decoupling eliminates ACP protocol strings from persistent UI parts, projection helpers, and Renderer card routing alike.

## Consequences

- ACP protocol specifics (`@cherrystudio/agent-runtime-acp*`, permission sentinel IDs, `localAcpTool` construction, and protocol-specific auth/CLI branching) remain confined to Main's ACP runtime and shared preset catalogs.
- Historical SQLite rows containing `ACP: ...`, `input.localAcpTool`, `data-acp-content`, and `data-acp-session-message` continue rendering without migration, and paired mobile remote-access clients receive the expected wire shape.
- Read-boundary aliases in `externalTool.ts`, `externalPart.ts`, `uiParts.ts`, and `remoteAccess/*` must stay aligned whenever canonical external tool or content schemas evolve.

## Verification

- AC1 — `pnpm exec vitest run --project shared src/shared/ai/__tests__/acpBoundary.test.ts` plus `pnpm test:renderer AgentComposer LocalAgentModelControl slashCommandsTool LocalAgentDirectory`: verifies declarative `LocalRuntimeCapabilities` / `LocalAgentSlashCommandUi` descriptors and statically forbids `protocol === 'acp'`, `@cherrystudio/agent-runtime-*-acp*` imports, or `antigravity` preset hardcoding in Renderer modules.
- AC2 — `pnpm test:main acpPermissionPolicy AgentSessionRuntimeService connections`: verifies `acpPermissionPolicy` owns `ACP_HOST_PERMISSION_MODE_ID` / `ACP_LAUNCH_BYPASS_VALUE` and that `AgentSessionRuntimeService` delegates idle views (`buildLocalIdleSessionView`) and live mode reconciliation (`applyPermissionMode`).
- AC3 — `pnpm test:main LocalAgentAuthService launchBinding launch` and `pnpm test:renderer LocalAgentLogin LocalAgentDirectory`: verifies protocol-neutral `logout` / `terminal-method` auth dispatch through `LocalRuntimeDriver` without `acpMethodId` or `protocol === 'acp'` guards (one host-specific ZCode binary check in `launch.test.ts:806` fails on machines with local `/Applications/ZCode.app`, unrelated to this change).
- AC4 — `pnpm test:main connections` and `pnpm exec vitest run --project shared src/shared/ai/__tests__/localAcpAskUserQuestion.test.ts`: verifies `AcpConnection` emits unprefixed tool names with `input.externalTool` while normalizing `AskUserQuestion` at ingress.
- AC5 — `pnpm test:renderer MessageProjectionService ExternalTool ReportArtifacts AgentExecutionTimeline chooseTool toolResponse ToolBlockGroup agentRightPaneProjection PermissionRequestComposer`: verifies `patchExternalToolTerminalDelta`, `ExternalTool`, diff/artifact previews, and right-pane projections across both `input.externalTool` and historical `input.localAcpTool` / `ACP:` parts.
- AC6 — `pnpm test:main interactionProjection remote`: verifies Remote Access history, live journal, and interaction approval projections emit identical mobile-compatible `ACP: <caption>` payloads for both new `externalTool` and legacy `localAcpTool` records.
- AC7 — `pnpm test:renderer ExternalContentBlock AgentSessionMessageBlock messagePartLayouts MessagePartsRenderer agentRightPaneProjection`: verifies `data-external-content` and `data-agent-session-message` alongside legacy `data-acp-content` and `data-acp-session-message` aliases render cleanly without SQLite migration, and project parent↔child subagent turns into standard `user`/`assistant` flow messages (`68/68` across `agentRightPaneProjection.test.ts` and `AgentSessionMessageBlock.test.tsx`).
- AC8 — Ephemeral desktop Electron verification (`CS_DEV_PROFILE_ROOT=.context/cherry-electron-dev/profile-ac8` & `profile-ac8-subagent`, CDP ports `9242`/`9244`) with deterministic mock ACP peer `mock-acp-peer.mjs`: verified custom ACP registration, `LocalAgentLogin` terminal + agent auth methods (`authenticate`), live Composer permission switch persisted as `acceptEdits`, new (`Tool` + `input.externalTool`, `data-external-content`, `data-agent-session-message`) and injected historical legacy (`ACP: LegacySearch` + `input.localAcpTool`, `data-acp-content`, `data-acp-session-message`) UI rendering side-by-side, unified `user`/`assistant` subagent right-pane flow rendering, and explicit ACP `logout` RPC with zero console/page errors.
- AC9 — `pnpm typecheck:node && pnpm typecheck:web && pnpm lint` (`oxlint --deny-warnings`), `pnpm --filter @cherrystudio/agent-runtime-qwen-acp typecheck`, and `acpBoundary.test.ts`: verifies schema-derived types (`z.infer`, `Pick`/`Extract`), closed `Record<LocalAgentProtocol, ...>` registries, and exhaustive `satisfies never` checks compile cleanly across Main, Shared, and Renderer.
