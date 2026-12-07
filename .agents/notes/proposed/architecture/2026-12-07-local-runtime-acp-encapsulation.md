# Agent Note: Local runtime ACP boundary encapsulation

Status: proposed

English | [中文](2026-12-07-local-runtime-acp-encapsulation.zh.md)

## Problem

ACP protocol details have leaked out of `src/main/ai/runtime/acp/` across shared schemas, Main orchestration, remote-access projection, and Renderer UI components:

1. **Protocol-string capability branching and harness coupling**: Components such as [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx), [AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx), [LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx), [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx), and [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) check `protocol === 'acp'` (or `=== 'acp' || === 'cursor'`) instead of reading declarative capabilities, and Renderer modules directly import `@cherrystudio/agent-runtime-*-acp` packages or check `presetId === 'antigravity-acp'`.
2. **Permission and auth policy leaks**: [localAgent](../../../../src/shared/ai/localAgent.ts) exports ACP sentinel IDs (`ACP_HOST_PERMISSION_MODE_ID`, `ACP_NATIVE_PLAN_VALUE`, `ACP_LAUNCH_BYPASS_VALUE`) consumed by [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts), [permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx), and [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts). Likewise, [LocalAgentAuthService](../../../../src/main/services/LocalAgentAuthService.ts), [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts), [ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts), and [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) branch on `protocol === 'acp'`, `acpMethodId`, and `'acp' | 'cli'`.
3. **Wire tool leakage**: [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) wraps unknown ACP tools as `toolName: "ACP: ..."` with `input: { localAcpTool }`, forcing [messageProjection](../../../../src/shared/ai/messageProjection.ts), [interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts), [agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts), and 8+ Renderer tool/layout/artifact files to unwrap `localAcpTool` and strip `'ACP: '` prefixes.
4. **Protocol-named persisted UI parts**: [uiParts](../../../../src/shared/data/types/uiParts.ts) exposes `data-acp-content` and `data-acp-session-message` directly in the persistent message union and Renderer part switch.

Without a clear runtime boundary, every new local protocol (`cursor`, `codex`, SDK harnesses) duplicates or extends these ad hoc `acp` special cases across the stack. This complements [Desktop agent runtime capabilities](2026-11-26-desktop-agent-runtime-capabilities.md), [ACP v1.35 completeness](../../implemented/architecture/2026-12-05-acp-v1-completeness.md), and [ACP remote tool titles](../../implemented/bug-fix/2026-12-04-acp-remote-tool-titles.md).

## Proposal

Encapsulate ACP completely inside Main's ACP driver/runtime (`src/main/ai/runtime/acp/` and `packages/agent-runtime-acp`) and preset descriptors, while preserving **zero SQLite migration** and **full wire compatibility for existing mobile remote-access clients**. Deliver across 4 stacked tracks under this Spec:

### Target Layer Architecture and Dependency Rules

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
| `src/shared/data/presets/` | Browser-safe facade importing CLI descriptors and declaring capability/command/model hints | No Node process spawning or Main-only policy |
| `src/main/ai/runtime/` | `LocalRuntimeDriver`, `LocalRuntimeAdapter`, `AgentRuntimeConnection` protocol-neutral contracts | No ACP sentinel ID checks or `localAcpTool` construction outside `acp/` |
| `src/main/ai/runtime/acp/` | Only owner of `@cherrystudio/agent-runtime-acp*`, `acpPermissionPolicy`, ACP login/logout, tool ingress normalization | Does not mutate SQLite schemas or bypass `LocalConnection` |
| `src/main/ai/agentSession/` | Session lifecycle & permission orchestration via `LocalRuntimeDriver` and `AgentRuntimeConnection` | Never imports `src/main/ai/runtime/acp/*`, `protocol === 'acp'`, or `ACP_*` constants |
| `src/main/services/` | Auth/CLI orchestration (`LocalAgentAuthService`, `localAgentCli`) via `LocalRuntimeDriver` | Never imports `acpDriver` / `acpPresets` directly or checks `protocol !== 'acp'` |
| `src/main/services/remoteAccess/` | Projects both `ExternalToolPresentation` and legacy `localAcpTool` to mobile-compatible wire format | Never drops compatibility fields required by paired mobile clients |
| `src/renderer/` | Consumes `LocalRuntimeCapabilities`, `readExternalTool`, `readExternalContentPart`, `readAgentSessionMessagePart` | Never imports `@cherrystudio/agent-runtime-*-acp*`, checks `protocol === 'acp'`, or reads `ACP_*` constants |

### Type Derivation and Algebraic Closure Rules

All primary runtime capability, permission view, auth, external tool, and persisted part contracts introduced or refactored by this Spec must satisfy two structural invariants:

- **Schema/value-first derivation (no parallel interfaces)**: Define canonical shared contracts as Zod schemas (`LocalRuntimeCapabilitiesSchema`, `ExternalToolPresentationSchema`, `ExternalContentPartDataSchema`, `AgentSessionMessagePartDataSchema`) or single-source `as const` descriptors, and derive TypeScript types via `z.infer<typeof ...>`, `.pick(...)` / `.extend(...)`, `Pick<...>` / `Extract<...>`, `ReturnType<...>`, and `satisfies`. Never hand-write a parallel `interface` or duplicate union alongside its schema.
- **Closed protocol registries (`Record<LocalAgentProtocol, ...>`)**: Model per-protocol runtime capabilities (`PROTOCOL_CAPABILITIES satisfies Record<LocalAgentProtocol, LocalRuntimeCapabilities>`) and runtime adapters (`localRuntimeAdapters: Record<LocalAgentProtocol, ...>`) as total maps over `LocalAgentProtocol` instead of `if (protocol === 'acp')` / `switch` chains, ensuring any new protocol triggers compile-time exhaustiveness checks at the single registry site.
- **Closed discriminated unions with exhaustive narrowing**: Model IPC terminal auth inputs, capability branches, `LocalAgentLogin` flow dispatch (`'agent' | 'terminal' | 'cli'`), and persisted `CherryDataPartTypes` normalizers as closed discriminated unions paired with `satisfies never` exhaustiveness checks at read/dispatch boundaries.
- **Derived compatibility aliases**: Export historical shims (`type LocalAcpTool = ExternalToolPresentation`, `'acp-content'` / `'acp-session-message'` part aliases) strictly as direct aliases of their canonical schemas/types rather than maintaining divergent legacy type hierarchies.

### Track 1: Capabilities Facade and Renderer Harness Decoupling

Derive declarative `LocalRuntimeCapabilities` in [localAgent](../../../../src/shared/ai/localAgent.ts) via Zod + a total `Record<LocalAgentProtocol, ...>` registry (`getLocalRuntimeCapabilities(presetId)`), and treat [localAgents](../../../../src/shared/data/presets/localAgents.ts) plus [localAgentModel](../../../../src/shared/ai/localAgentModel.ts) as the sole browser-safe facade for `@cherrystudio/agent-runtime-*-acp/cli` descriptors (including derived gateway model formatting helpers):

```ts
export const LocalRuntimeCapabilitiesSchema = z.strictObject({
  requiresActiveSessionLease: z.boolean(),
  supportsSessionRestoreCheck: z.boolean(),
  supportsAudioInput: z.boolean(),
  defersModelCatalogToSession: z.boolean(),
  supportsProtocolAuth: z.boolean(),
  supportsLogout: z.boolean(),
  modelPicker: z
    .strictObject({
      hideWhenCurrentOnly: z.boolean().optional(),
      ignoreLiveModelsInCatalogPicker: z.boolean().optional()
    })
    .optional()
})
export type LocalRuntimeCapabilities = z.infer<typeof LocalRuntimeCapabilitiesSchema>

export const PROTOCOL_CAPABILITIES = { ... } satisfies Record<LocalAgentProtocol, LocalRuntimeCapabilities>
```

| Current Leak Site | Existing Coupling | Target Capability / Facade Replacement |
| --- | --- | --- |
| [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx) | `protocol === 'acp'` (`usesAcpLease`, `checkLocalRestore`) | `capabilities.requiresActiveSessionLease`, `capabilities.supportsSessionRestoreCheck` |
| [AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx) | `localProtocol === 'acp' \|\| localProtocol === 'cursor'` | `capabilities.supportsAudioInput` |
| [LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx) | Direct `qwenPreset` import and `isAcp` branching | `capabilities.defersModelCatalogToSession`, `capabilities.modelPicker`, and facade helper in [localAgentModel](../../../../src/shared/ai/localAgentModel.ts) |
| [useLocalAgentModelSelection](../../../../src/renderer/hooks/agent/useLocalAgentModelSelection.ts) | Direct `dshModelAddress` import from `@cherrystudio/agent-runtime-deepseek-harness-acp/cli` | Facade helper in [localAgentModel](../../../../src/shared/ai/localAgentModel.ts) |
| [modelSupport](../../../../src/renderer/services/codeCliConfig/modelSupport.ts) | Direct `antigravityCli`, `codeBuddyCli`, `gooseCli`, `poolsideCli` imports | Endpoint lookup from [codeCliTools](../../../../src/shared/data/presets/codeCliTools.ts) |
| [slashCommandsTool](../../../../src/renderer/components/composer/tools/definitions/slashCommandsTool.tsx) | Hardcoded `presetId === 'antigravity-acp'` check | Preset slash-command presentation metadata on [localAgents](../../../../src/shared/data/presets/localAgents.ts) |
| [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx) | `protocol === 'acp'` UI visibility and action gates | `capabilities.supportsProtocolAuth` and `capabilities.supportsLogout` |

### Track 2: Runtime-Owned Permission Policy and Unified Auth

Extend [LocalRuntimeDriver](../../../../src/main/ai/runtime/LocalRuntimeDriver.ts) (`LocalRuntimeAdapter`) and [runtime types](../../../../src/main/ai/runtime/types.ts) (`AgentRuntimeConnection`) so Main orchestration and services never implement protocol-specific permission or auth rules:

- **Permission policy ownership**: Move `ACP_HOST_PERMISSION_MODE_ID`, `ACP_NATIVE_PLAN_VALUE`, `ACP_LAUNCH_PERMISSION_ID`, `ACP_LAUNCH_BYPASS_VALUE`, `getAcpHostPermissionModeSelection`, `getAcpLaunchBypassArgs`, `getAcpLaunchPermission`, and `getAcpNativePlanModes` from [localAgent](../../../../src/shared/ai/localAgent.ts) into [acpPermissionPolicy](../../../../src/main/ai/runtime/acp/acpPermissionPolicy.ts).
- **Protocol-neutral selection metadata**: Add `hostManaged?: true` on `LocalAgentSelection` and `usesCanonicalLabel?: true` / `requiresReconnect?: true` on selection choices so [permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx) and [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts) never match ACP sentinel strings.
- **Permission adapter hooks (derived idle view)**: Add `buildIdleSessionView?(config, context)` returning `Pick<Extract<LocalAgentSessionView, { info: null }>, 'permissionUnavailable' | 'idleMode' | 'idleHostPermission' | 'idleLaunchPermission'>` to `LocalRuntimeAdapter`, and `applyPermissionMode?(mode)` to `AgentRuntimeConnection`; [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) delegates idle selection synthesis and live mode switching (including ACP's private two-control native-plan + host-permission switch) to the driver/connection without inventing parallel view interfaces.
- **Unified Auth IPC and closed union dispatch**: Replace `login: { acpMethodId }` in [ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts) and [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts) with a closed discriminated union (`z.discriminatedUnion('kind', ...)` / derived `terminalMethodId` branch), add `logout` and `resolveTerminalAuth(config, methodId)` (reusing `LocalAgentConfiguration`, `LocalAgentAuthMethod`, and `LocalAgentLaunchSettings`) to `LocalRuntimeAdapter`, remove `getLocalAgentProtocol(...) !== 'acp'` and direct `acpDriver` imports from [LocalAgentAuthService](../../../../src/main/services/LocalAgentAuthService.ts) and `localAgentCli`, and dispatch [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) over the closed flow union `'agent' | 'terminal' | 'cli'` with `satisfies never`.

### Track 3: Protocol-Neutral External Tool Presentation and Compatibility Boundary

Create a single shared contract module `src/shared/ai/externalTool.ts` (replacing the ACP-named tool helpers in [localAgent](../../../../src/shared/ai/localAgent.ts)) so tool consumers only speak a single schema-derived, protocol-neutral model:

- **Schema-derived `ExternalToolPresentation` (`input.externalTool`)**: Define `ExternalToolPresentationSchema` as the authoritative source (`ExternalToolPresentation = z.infer<typeof ExternalToolPresentationSchema>`), derive sub-field schemas via `.shape` / `.pick`, and export `type LocalAcpTool = ExternalToolPresentation` solely as a derived alias covering `turnEnded`, `title`, `name`, `kind`, `status`, `locations`, `content`, `rawInput`, `rawOutput`, `resultField`, `diffPaths`, `terminals`, and `terminalDetails`.
- **ACP ingress emission**: [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) continues normalizing known semantic tools (`AskUserQuestion`, etc.) at ingress, and emits clean unprefixed tool names (without `'ACP: '`) plus `input: { externalTool }` for generic ACP tools and host-delegated tools (`Write`, `Terminal`, `Open URL`).
- **Single read-boundary adapter**: `readExternalTool(toolName, input)` transparently normalizes new `input.externalTool` payloads, historical persisted `input.localAcpTool` payloads, and legacy `'ACP: Terminal'` / `'ACP: Write'` parts with zero SQLite migration. `patchExternalToolTerminalDelta(part, delta)` handles live terminal updates in [messageProjection](../../../../src/shared/ai/messageProjection.ts) for whichever storage key (`externalTool` or `localAcpTool`) the part holds.
- **Renderer and Remote Access consumers**: Generalize `AcpTool.tsx` to `ExternalTool.tsx` (`getExternalToolDisclosure`) and update `chooseTool.tsx`, `toolResponse.ts`, `ToolBlockGroup.tsx`, `AgentToolCallCard.tsx`, `PermissionRequestComposer.tsx`, `ReportArtifacts.tsx`, and `agentRightPaneProjection.ts` to consume `readExternalTool`. Update [interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts), [agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts), and `agentJournal.ts` to read `readExternalTool` while preserving the mobile paired-device wire contract from [ACP remote tool titles](../../implemented/bug-fix/2026-12-04-acp-remote-tool-titles.md).

### Track 4: Protocol-Neutral Persisted Content and Subagent Session Message Parts

Introduce `src/shared/ai/externalPart.ts` alongside [uiParts](../../../../src/shared/data/types/uiParts.ts) so non-text rich blocks and inter-session messages stop encoding `"acp"` into persistent part names:

- **Canonical derived part schemas**: Define `ExternalContentPartDataSchema` and `AgentSessionMessagePartDataSchema` in `src/shared/ai/externalPart.ts`, derive `ExternalContentPartData` and `AgentSessionMessagePartData` via `z.infer`, wire them into `CherryDataPartTypes` (`'external-content'` and `'agent-session-message'`) in [uiParts](../../../../src/shared/data/types/uiParts.ts), and switch [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) writes to those canonical types.
- **Closed legacy compatibility aliases**: Keep `'acp-content'` and `'acp-session-message'` in `CherryDataPartTypes` solely as derived type aliases of their canonical schemas, normalized through exhaustive (`satisfies never`) helpers `readExternalContentPart(part)` and `readAgentSessionMessagePart(part)` at the shared layout/metadata/right-pane boundary; rename `AcpContentBlock.tsx` / `AcpSessionMessageBlock.tsx` to `ExternalContentBlock.tsx` / `AgentSessionMessageBlock.tsx`.

| Flow / Artifact | Historical Persisted Shape | New Persisted Shape | Shared Normalizer & Boundary | Mobile Remote-Access Wire |
| --- | --- | --- | --- | --- |
| Generic external tool | `ACP: <name>` + `input.localAcpTool` | `<name>` + `input.externalTool` | `readExternalTool` & `patchExternalToolTerminalDelta` | Preserves `ACP: <caption>` & `localAcpTool`-compatible view |
| Semantic question tool | `AskUserQuestion` or legacy `ACP:` | `AskUserQuestion` at ingress | `getCanonicalToolName` | `question` interaction schema |
| Rich media / resource part | `data-acp-content` | `data-external-content` | `readExternalContentPart` | Compatible part projection |
| Subagent message part | `data-acp-session-message` | `data-agent-session-message` | `readAgentSessionMessagePart` | Compatible part projection |

### Stacked Implementation Plan and Boundary Verification

| Layer | Branch & PR | Scope & AC Coverage | Verification Gate |
| --- | --- | --- | --- |
| Layer 0 (Spec) | `acp-encapsulation/spec` (this Spec PR) | Architecture design, module ownership, contracts (`AC1–AC9`, `proposed`) | `pnpm docs:check`, `pnpm docs:check-notes`, `pnpm docs:check-pairing` |
| Layer 1 | `acp-encapsulation/capabilities` | Track 1 (`AC1`, `AC9`): `LocalRuntimeCapabilities` + Renderer harness decoupling | Filtered unit/renderer tests, `typecheck`, `oxlint`, static import guard |
| Layer 2 | `acp-encapsulation/permission-auth` | Track 2 (`AC2`, `AC3`, `AC9`): Driver-owned permission/auth contracts | Main & renderer auth/permission tests, `typecheck`, `oxlint` |
| Layer 3 | `acp-encapsulation/tool-presentation` | Track 3 (`AC4–AC6`, `AC9`): `ExternalToolPresentation` + remote-access compatibility | Projection/remote/renderer tool tests + historical replay cases |
| Layer 4 (Final) | `acp-encapsulation/message-parts` | Track 4 (`AC7–AC9`) + lifecycle transition `proposed → implemented` | Full unit/renderer/Electron E2E (`AC8`), `pnpm agent-notes:check-transition` |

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
- AC9 — Primary runtime capability, permission view, auth, external tool, and persisted part types are derived from authoritative Zod schemas, Pick/Extract/ReturnType compositions, or closed Record<LocalAgentProtocol, ...> / discriminated-union definitions with exhaustive checks instead of hand-written parallel interfaces. (verification: unit)

## Risks

- Legacy read aliases in shared schemas and remote-access projections must not drift from the new `ExternalToolPresentation` and `data-external-content` / `data-agent-session-message` shapes; keep one shared read-normalization helper per boundary and test both new and legacy payloads side by side.
- Removing direct `@cherrystudio/agent-runtime-*-acp` imports from Renderer may require moving tiny browser-safe preset descriptors or lookup tables into `src/shared/`; verify Web and Node bundles do not pull Node-only runtime modules into Renderer.
- Dropping the `'ACP: '` tool-name prefix changes raw `toolName` for new sessions; Renderer tool routing must treat `externalTool` presence (via `isToolUIPart` / `readExternalTool`) as authoritative for generic external tools while letting canonical semantic tools (`AskUserQuestion`, etc.) match by canonical name first.
