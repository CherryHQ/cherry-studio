# Agent Note: Local runtime ACP boundary encapsulation

Status: proposed

English | [中文](2026-12-07-local-runtime-acp-encapsulation.zh.md)

## Problem

ACP protocol details have leaked out of `src/main/ai/runtime/acp/` across shared schemas, Main orchestration, remote-access projection, and Renderer UI components:

1. **Protocol-string capability branching and harness coupling**: Components such as [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx), [AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx), [LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx), [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx), and [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) check `protocol === 'acp'` (or `=== 'acp' || === 'cursor'`) instead of reading declarative capabilities, and Renderer modules directly import `@cherrystudio/agent-runtime-*-acp` packages or check `presetId === 'antigravity-acp'`.
2. **Permission and auth policy leaks**: [localAgent](../../../../src/shared/ai/localAgent.ts) exports ACP sentinel IDs (`ACP_HOST_PERMISSION_MODE_ID`, `ACP_NATIVE_PLAN_VALUE`, `ACP_LAUNCH_BYPASS_VALUE`) consumed by [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts), [permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx), and [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts). Likewise, [LocalAgentAuthService](../../../../src/main/services/LocalAgentAuthService.ts), [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts), [ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts), and [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) branch on `protocol === 'acp'`, `acpMethodId`, and `'acp' | 'cli'`.
3. **Wire tool leakage**: `AcpConnection` wraps unknown ACP tools as `toolName: "ACP: ..."` with `input: { localAcpTool }`, forcing [messageProjection](../../../../src/shared/ai/messageProjection.ts), [interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts), [agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts), and 8+ Renderer tool/layout/artifact files to unwrap `localAcpTool` and strip `'ACP: '` prefixes.
4. **Protocol-named persisted UI parts**: [uiParts](../../../../src/shared/data/types/uiParts.ts) exposes `data-acp-content` and `data-acp-session-message` directly in the persistent message union and Renderer part switch.

Without a clear runtime boundary, every new local protocol (`cursor`, `codex`, SDK harnesses) duplicates or extends these ad hoc `acp` special cases across the stack. This complements [Desktop agent runtime capabilities](2026-11-26-desktop-agent-runtime-capabilities.md), [ACP v1.35 completeness](../../implemented/architecture/2026-12-05-acp-v1-completeness.md), and [ACP remote tool titles](../../implemented/bug-fix/2026-12-04-acp-remote-tool-titles.md).

## Proposal

Encapsulate ACP completely inside Main's ACP driver/runtime (`src/main/ai/runtime/acp/` and `packages/agent-runtime-acp`) and preset descriptors, while preserving **zero SQLite migration** and **full wire compatibility for existing mobile remote-access clients**. Deliver across 4 stacked tracks under this Spec:

### Track 1: Declarative `LocalRuntimeCapabilities` and Renderer Harness Decoupling

- Define a protocol-neutral `LocalRuntimeCapabilities` structure derived from preset metadata and runtime defaults (`getLocalRuntimeCapabilities(presetId)` in [localAgent](../../../../src/shared/ai/localAgent.ts)) covering `requiresActiveSessionLease`, `supportsSessionRestoreCheck`, `supportsAudioInput`, `defersModelCatalogToSession`, `supportsProtocolAuth`, and `supportsLogout`.
- Replace `protocol === 'acp'` capability checks across `AgentChat`, `AgentComposer`, `LocalAgentModelControl`, `LocalAgentDirectory`, `AgentSessionRuntimeService`, and shared model helpers with capability flag reads.
- Move preset/harness-specific metadata (such as slash-command quirks, session-only model hints, and CLI model-address resolution) into preset/shared descriptors so Renderer UI components no longer import `@cherrystudio/agent-runtime-*-acp` packages directly or branch on `presetId === 'antigravity-acp'`.

### Track 2: Runtime-Owned Permission Policy and Unified Auth Contract

- **Permission policy**: Remove `ACP_HOST_PERMISSION_MODE_ID` and `ACP_LAUNCH_BYPASS_VALUE` branches from `AgentSessionRuntimeService`, `permissionModeTool`, and `localAgentLabels`.
  - Expose optional protocol-neutral metadata on `LocalAgentSelection` (such as `hostManaged?: true` and option-level `requiresReconnect?: true`) instead of sentinel string IDs.
  - Delegate idle permission/launch selection synthesis and live permission-mode reconciliation through `LocalRuntimeAdapter` (`getIdleSessionView`) and `AgentRuntimeConnection` (`applyPermissionMode`). ACP's two-control native-plan + host-permission orchestration stays private to [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts).
- **Authentication**: Unify login and logout behind `LocalRuntimeAdapter`:
  - Replace `login: { acpMethodId }` in `src/shared/ipc/schemas/ai.ts` and `openLocalAgentTerminal` with protocol-neutral `login: { terminalMethodId }`.
  - Dispatch `logout` and `resolveTerminalAuth` via `localRuntimeAdapters` without `getLocalAgentProtocol(...) !== 'acp'` guards in `LocalAgentAuthService` and `localAgentCli`.
  - Unify `LocalAgentLogin` around typed method capabilities rather than parallel `'acp' | 'cli'` flow branches.

### Track 3: Protocol-Neutral `ExternalToolPresentation` (Zero-SQL & Remote-Access Compatible)

- Introduce a protocol-neutral `ExternalToolPresentationSchema` (`input.externalTool`) in [localAgent](../../../../src/shared/ai/localAgent.ts) representing runtime-agnostic metadata (`title`, `name`, `kind`, `status`, `diffPaths`, `locations`, `terminals`, `terminalDetails`, `rawInput`, `resultField`, `turnEnded`).
- Emit clean unprefixed tool names (e.g., `tool.name ?? tool.title` without `'ACP: '`) and `input: { externalTool }` from `AcpConnection` for generic ACP tools; continue normalizing known semantic tools (`AskUserQuestion`, etc.) at ingress before emitting `DynamicToolUIPart`.
- Provide one shared read-boundary adapter (`readExternalTool(toolName, input)`) that transparently reads **both** new `input.externalTool` parts and historical SQLite-persisted `input.localAcpTool` / `'ACP: ...'` records without requiring any SQLite migration.
- Generalize [messageProjection](../../../../src/shared/ai/messageProjection.ts) terminal delta patching, Renderer tool routing/cards/artifacts (`chooseTool`, `toolResponse`, `ToolBlockGroup`, `AgentToolCallCard`, `AcpTool`, `PermissionRequestComposer`, `ReportArtifacts`), and right-pane projections to consume `ExternalToolPresentation` / `readExternalTool` (renaming generic UI components as appropriate).
- Keep [interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts), [agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts), and `agentJournal.ts` projecting both `externalTool` and legacy `localAcpTool` into the existing mobile paired-device wire contract documented in [ACP remote tool titles](../../implemented/bug-fix/2026-12-04-acp-remote-tool-titles.md).

### Track 4: Protocol-Neutral Persisted Content and Subagent Session Message Parts

- Add protocol-neutral `data-external-content` and `data-agent-session-message` entries to `CherryDataPartTypes` in [uiParts](../../../../src/shared/data/types/uiParts.ts), and switch `AcpConnection` writes to those types.
- Retain `data-acp-content` and `data-acp-session-message` strictly as read-only legacy part aliases resolved at a single presentation/layout normalization boundary (`messagePartPresentation`, `messagePartLayouts`, `toolParentMetadata`, `MessagePartsRenderer`, `agentRightPaneProjection`), ensuring historical sessions render identically with zero SQLite migration.

## Alternatives considered

- **SQLite data migration rewriting saved parts**: Rejected because mutating historical message JSON across existing databases adds upgrade risk, irreversible churn, and breaks downgrade safety when a thin read-boundary alias handles legacy records cleanly.
- **Changing the mobile paired-device wire schema alongside desktop refactoring**: Rejected because existing mobile clients expect the current `localAcpTool`-compatible caption and field limits; keeping the translation at `src/main/services/remoteAccess/` avoids a coordinated mobile protocol bump.
- **Capabilities + Auth/Permission only (leaving `localAcpTool` and `data-acp-*` in place)**: Rejected because the user asked for full end-to-end decoupling under one Spec, which can still be delivered incrementally via stacked implementation PRs (`gh-stack`).

## Acceptance criteria

- AC1 — Local runtime UI and orchestration components read declarative LocalRuntimeCapabilities instead of branching on protocol === 'acp' or importing ACP harness packages directly in renderer presentation components. (verification: unit)
- AC2 — AgentSessionRuntimeService delegates idle permission-view synthesis and live permission-mode reconciliation to LocalRuntimeAdapter and AgentRuntimeConnection, and neither AgentSessionRuntimeService nor renderer composer tools reference ACP_HOST_PERMISSION_MODE_ID or ACP_LAUNCH_BYPASS_VALUE. (verification: unit)
- AC3 — LocalAgentAuthService, openLocalAgentTerminal, IPC ai.local_agents.open_terminal, and LocalAgentLogin dispatch logout and terminal authentication through protocol-neutral runtime adapter contracts without protocol === 'acp' guards or acpMethodId wire fields. (verification: unit)
- AC4 — New ACP tool calls emit protocol-neutral ExternalToolPresentation payloads without the ACP: toolName prefix, while known semantic tools such as AskUserQuestion continue normalizing to canonical tool parts at ingress. (verification: unit)
- AC5 — Live terminal delta patching in messageProjection.ts, renderer tool cards, permission composer previews, artifact extraction, and right-pane projections work identically for both new ExternalToolPresentation parts and historical persisted localAcpTool / ACP: parts with zero SQLite migration. (verification: renderer)
- AC6 — Remote access history, live journal, and interaction projections preserve existing mobile paired-device wire compatibility for both new ExternalToolPresentation parts and legacy localAcpTool records. (verification: unit)
- AC7 — New ACP non-text content and inter-session subagent messages persist as data-external-content and data-agent-session-message, while historical data-acp-content and data-acp-session-message records continue to render identically in chat and subagent flows without SQLite migration. (verification: renderer)
- AC8 — Desktop Electron verification confirms live ACP permission switching, terminal login/logout, tool rendering (including historical saved messages), and subagent session messages show no behavioral or visual regression. (verification: Electron)

## Risks

- Legacy read aliases in shared schemas and remote-access projections must not drift from the new `ExternalToolPresentation` and `data-external-content` / `data-agent-session-message` shapes; keep one shared read-normalization helper per boundary and test both new and legacy payloads side by side.
- Removing direct `@cherrystudio/agent-runtime-*-acp` imports from Renderer may require moving tiny browser-safe preset descriptors or lookup tables into `src/shared/`; verify Web and Node bundles do not pull Node-only runtime modules into Renderer.
- Dropping the `'ACP: '` tool-name prefix changes raw `toolName` for new sessions; Renderer tool routing must treat `externalTool` presence (via `isToolUIPart` / `readExternalTool`) as authoritative for generic external tools while letting canonical semantic tools (`AskUserQuestion`, etc.) match by canonical name first.
