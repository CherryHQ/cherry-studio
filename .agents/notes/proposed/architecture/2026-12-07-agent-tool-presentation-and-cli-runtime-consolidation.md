# Agent Note: Canonical tool presentation, unified CLI runtime descriptors, and domain naming boundaries

Status: proposed

English | [中文](2026-12-07-agent-tool-presentation-and-cli-runtime-consolidation.zh.md)

## Problem

PR `#26669` ([Local runtime ACP boundary encapsulation](../../implemented/architecture/2026-12-07-local-runtime-acp-encapsulation.md)) enforced five text-matching rules in [acpBoundary.test.ts](../../../../src/shared/ai/__tests__/acpBoundary.test.ts) while leaving protocol-coupled tool presentation, fragmented CLI descriptors, and inconsistent domain directories intact:

1. **Cosmetic ACP decoupling and parallel tool-rendering pipelines**:
   - Renaming `localAcpTool` to `externalTool`, `data-acp-content` to `data-external-content`, and `data-acp-session-message` to `data-agent-session-message` preserved ACP's exact wire schema (`ExternalToolPresentationSchema` with ACP `kind`, `locations`, `content`/`diff`/`terminal`/`session`, `terminals`/`terminalDetails`, `turnEnded`) across [uiParts.ts](../../../../src/shared/data/types/uiParts.ts), `src/shared/ai/externalTool.ts`, `src/shared/ai/externalPart.ts`, [messageProjection.ts](../../../../src/shared/ai/messageProjection.ts), and `ExternalTool.tsx`.
   - `codexToolPresentation.ts` adopted `ExternalToolPresentation`, turning ACP's wire shape into a parallel second tool-rendering pipeline alongside the standard `AgentToolsType` cards.
   - Tool adaptation for every other runtime is also misplaced in Renderer: [agentToolTypes.ts](../../../../src/renderer/components/chat/messages/tools/shared/agentToolTypes.ts) imports tool input/output types directly from `@anthropic-ai/claude-agent-sdk/sdk-tools`; [toolResponse.ts](../../../../src/renderer/components/chat/messages/tools/toolResponse.ts) hardcodes `PI_AGENT_TRANSPORT`, `CHERRY_RUNTIME_TOOL_RENDER_NAMES`, Pi input key translation (`path`/`oldText`/`newText` to `file_path`/`old_string`/`new_string`), and Pi MCP result unwrapping; [chooseTool.tsx](../../../../src/renderer/components/chat/messages/tools/chooseTool.tsx) and [AgentToolCallCard.tsx](../../../../src/renderer/components/chat/messages/tools/agent/AgentToolCallCard.tsx) scatter special cases for built-in tools (`builtin_*`, `CHERRY_AGENT_TOOL_NAMES`, `isCherrySessionTool`, `TO_MARKDOWN_RUNTIME_TOOL_NAME`) and `if (externalTool)` branches, duplicated again in [ReportArtifacts.tsx](../../../../src/renderer/components/chat/messages/tools/agent/ReportArtifacts.tsx).
2. **Fragmented CLI and local-runtime descriptors with redundant capability tables**:
   - External CLI tools have three overlapping identity catalogs: the 13-entry `CodeCli` enum in [codeCli.ts](../../../../src/shared/types/codeCli.ts), 30+ entries in `LOCAL_AGENT_PRESETS` in [localAgents.ts](../../../../src/shared/data/presets/localAgents.ts), and `MODEL_CONFIGURED_CLI_TOOL_IDS` / `FILE_CONFIGURED_CLI_TOOL_IDS` in [targets.ts](../../../../src/shared/cliConfig/targets.ts), forcing `codeCliForLocalAgent.ts` to reverse-lookup IDs by matching executable filenames.
   - [modelSupport.ts](../../../../src/renderer/services/cliConfig/modelSupport.ts) mixes three lookup styles: the pass-through `LOCAL_CLI_MODEL_ENDPOINTS` bag in [localAgentModel.ts](../../../../src/shared/ai/localAgentModel.ts) (added for 4 ACP packages solely to satisfy static import checks), `CodeCli` enum keys, and raw string literals, duplicating endpoint rules across `CLI_TOOL_PROVIDER_MAP` and `modelSupportsCliTool`.
   - `PROTOCOL_CAPABILITIES` in [localAgents.ts](../../../../src/shared/data/presets/localAgents.ts) expands `protocol === 'acp'` into five identical booleans (`requiresActiveSessionLease`, `defersModelCatalogToSession`, `supportsProtocolAuth`, `supportsLogout`, `requiresPresetLaunchForSubscriptionUsage`), while `runtimeCapabilities` overrides hold two single-preset quirks (`minimax` subscription usage and `qwen` model-picker flags), separate from top-level preset capabilities (`compactionSummary`, `skillCommands`, `promptSuggestion`, `slashCommandUi`) and built-in [agentRuntimeCapabilities.ts](../../../../src/shared/ai/agentRuntimeCapabilities.ts).
3. **Unclear module naming and directory ownership across `codeCli`, `localAgent`, and `agent`**:
   - External CLI host code is split across `src/renderer/pages/code/` (`CodeCliPage.tsx` alongside `LocalAgent*.tsx`), `src/renderer/routes/settings/local-agents.tsx`, `src/main/services/codeCli/localAgentCli.ts`, top-level `src/main/services/LocalAgentAuthService.ts`, `src/main/ai/runtime/cli/LocalAgentOverlayService.ts`, and multiple `src/shared/` preset/type modules.

Once implemented, this Spec partially supersedes [Local runtime ACP boundary encapsulation](../../implemented/architecture/2026-12-07-local-runtime-acp-encapsulation.md): it preserves `acpPermissionPolicy.ts` ownership, driver-owned auth and idle-session hooks on `LocalRuntimeDriver`, and `LocalAgentTerminalLoginSchema`, while superseding `ExternalToolPresentation` / `externalTool` / `data-external-*` renderer routing, the `PROTOCOL_CAPABILITIES` / `runtimeCapabilities` split, `LOCAL_CLI_MODEL_ENDPOINTS`, and preset-embedded `slashCommandUi`. It complements [Desktop agent runtime capabilities](2026-11-26-desktop-agent-runtime-capabilities.md) and [Launch-scoped model binding](2026-11-27-local-agent-launch-model-binding.md).

## Proposal

Push tool adaptation, CLI metadata, and boundary ownership into three independent tracks executed as a stacked PR series:

```mermaid
flowchart TB
  Packages["Runtime & Built-in Packages (claude-code / pi-durable / codex / cursor / acp / builtin-tools)"]
  Contract["Canonical Tool Contract (@cherrystudio/agent-runtime/tools) & Unified CLI Descriptor"]
  ReadBoundary["Single Persistence Read-Boundary Normalizer"]
  RemoteBoundary["Remote Access Wire Adapter (src/main/services/remoteAccess/)"]
  Renderer["Pure Canonical Renderer (chooseTool / AgentToolCallCard / ReportArtifacts / modelSupport)"]

  Packages --> Contract
  Contract --> Renderer
  ReadBoundary --> Contract
  Contract --> RemoteBoundary
```

### Track 1 (P0): Canonical tool contract and package-owned adaptation

Define a runtime-agnostic, Zod-validated canonical tool contract in [agent-runtime](../../../../packages/agent-runtime/README.md) (browser-safe subpath `@cherrystudio/agent-runtime/tools`), removing all `@anthropic-ai/claude-agent-sdk` imports from Renderer while keeping `@cherrystudio/agent-runtime` free of Cherry Studio application dependencies.

- **Three-tier tool extensibility (`core` / `generic` / `custom`)**: Separate stable cross-harness tools from harness-unique tools and app built-ins without growing `@cherrystudio/agent-runtime/tools` unboundedly or degrading unique tools to flat JSON tables:
- **Wire identity invariant**: Preserve each runtime's native wire `toolName` and raw `input` wherever needed by approval policies, `disabledTools` write-back (such as Pi Durable lowercase tool IDs in [piBuiltinTools.ts](../../../../src/shared/ai/piBuiltinTools.ts)), or native history replay; keep canonical tool mapping separate from policy identity.

| Tier | Scope | Contract ownership | Renderer behavior |
|---|---|---|---|
| **Tier 1: Core semantic tools** | Standard tools shared across runtimes (`read`, `write`, `edit`, `multi_edit`, `grep`, `glob`, `shell`, `shell_output`, `web_search`, `web_fetch`, `ask_user_question`, `todo_write`, `exit_plan_mode`, `subagent`, `skill`) | Core discriminated union in `@cherrystudio/agent-runtime/tools` | First-class typed cards aligned across Claude Code, Pi Durable, Codex, Cursor, and ACP |
| **Tier 2: Structured `generic` tool** | Majority of harness-unique tools and third-party MCP tools (e.g. `EnterWorktree`, `TeamCreate`, CLI-private operations) | `@cherrystudio/agent-runtime/tools` (`kind: 'generic'`) with `title`, `category` (`file`, `shell`, `search`, `web`, `subagent`, `plan`, `other`), `locations`, standardized `blocks` (`markdown`, `code`, `diff`, `terminal`, `media`, `subagent_link`), and fallback `args`/`output` on the projection channel (never `input.externalTool`) | Single structured block renderer requiring zero Renderer changes |
| **Tier 3: Namespaced `custom` extension** | Cherry app built-in tools (`cherry:kb_search`, `cherry:generate_image`, `cherry:to_markdown`, `cherry:report_artifacts`, `cherry:session_create`, `cherry:session_send`, `cherry:automation_repl`, `cherry:memory`, `cherry:meta`) and harness-unique bespoke UIs (`claude:workflow`, `claude:notebook_edit`, `pi:codemode`) | Owning package or app built-in module ([builtinTools.ts](../../../../src/shared/ai/builtinTools.ts)) emits `kind: 'custom'` with mandatory Tier 2 `fallback` | Extensible registry dispatches by `customType`; unregistered consumers, Mobile Remote Access, and exports degrade automatically to `fallback` |

```ts
export interface CustomToolCall {
  kind: 'custom'
  customType: `${string}:${string}`
  payload: unknown
  fallback: GenericToolCall
}
```

| Owning package or module | Adaptation pushed into package | Ad hoc glue removed from Renderer / Main |
|---|---|---|
| Built-in tools (`src/shared/ai/builtinTools.ts` and tool definitions) | App-owned Tier 1 / Tier 3 (`custom`) adapters with mandatory Tier 2 `fallback` for `kb_*`, `web_search`, `web_fetch`, `generate_image`, `to_markdown`, `report_artifacts`, `session_create`, `session_send`, `automation_repl`, `memory`, `meta` plugged into the extensible registry | Hardcoded sets and switches (`CHERRY_AGENT_TOOL_NAMES`, `builtin_*`, `TO_MARKDOWN_RUNTIME_TOOL_NAME`, `isCherrySessionTool`) in `chooseTool.tsx` and `AgentToolCallCard.tsx` |
| [agent-runtime-claude-code](../../../../packages/agent-runtime-claude-code/README.md) | Maps Claude Agent SDK calls into `@cherrystudio/agent-runtime/tools` Tier 1, Tier 2 `generic` blocks, and Tier 3 `custom` (`claude:workflow`, `claude:notebook_edit`, etc. with `fallback`) | Direct `@anthropic-ai/claude-agent-sdk/sdk-tools` type imports in `agentToolTypes.ts` |
| [agent-runtime-pi-durable](../../../../packages/agent-runtime-pi-durable/README.md) | Maps `read`, `write`, `edit` (single and multi), `bash`, `pwsh`, `subagent`, `todo_write`, `exit_plan_mode`, `codemode` (`pi:codemode` Tier 3 with `fallback`), and Pi MCP result unwrapping (`structuredContent` / content arrays) into `@cherrystudio/agent-runtime/tools` | `PI_AGENT_TRANSPORT`, `CHERRY_RUNTIME_TOOL_RENDER_NAMES`, `normalizeToolInput`, and `resultProviderMetadata?.pi?.result` decoding in `toolResponse.ts` |
| `packages/agent-runtime-codex` | Projects `commandExecution` (`read`/`listFiles`/`search`/`execute`), `fileChange`, `webSearch`, `mcpToolCall`, `dynamicToolCall`, and `subAgentActivity` directly into Tier 1 / Tier 2 `@cherrystudio/agent-runtime/tools` | `src/main/ai/runtime/codex/codexToolPresentation.ts` dependence on `ExternalToolPresentation` and `{ externalTool }` wrappers |
| `packages/agent-runtime-cursor` | Explicitly maps Cursor SDK tool payloads into Tier 1 / Tier 2 `@cherrystudio/agent-runtime/tools` | Naive `tool.type` capitalization in Cursor's adapter |
| [agent-runtime-acp](../../../../packages/agent-runtime-acp/README.md) and harness `*-acp` packages | `@cherrystudio/agent-runtime-acp` stays strictly a protocol host and ACP v1 spec fallback (`kind`, `title`, `locations`, `content` `diff`/`terminal`/`session` without guessing harness `rawInput` keys), while concrete harness `*-acp` packages own their `tools.ts`, `permissions.ts`, and `subagent.ts` adapters (`antigravity`, `kimi`, `grok`, `qwen`, `opencode`, `deepseek-harness`, `pi`, `hermes`, `omp`, `codebuddy`, `kiro`, `cline`, `copilot`, `amp`, `factory`) via `AcpHarnessAdapter` | `{ externalTool }` wrappers, `part-tool-terminal` mutation of `input.externalTool.terminals`, generic ACP `rawInput` heuristics, and UI-side `AskUserQuestion` guessing |

#### Tool permission boundary (Track 1 scope vs. out of scope)

- **In scope — approval carrier decoupling and preview parity**: Unify [PermissionRequestComposer.tsx](../../../../src/renderer/components/composer/variants/PermissionRequestComposer.tsx) tool previews onto `@cherrystudio/agent-runtime/tools` and the extensible registry (removing `readExternalTool` and `getExternalToolDisclosure`). Define one shared `ToolApprovalOption` / `ToolApprovalPrompt` contract in `@cherrystudio/agent-runtime` unifying [approvals.ts](../../../../packages/agent-runtime-codex/src/approvals.ts) and `LocalPermissionOption` in [localAgent.ts](../../../../src/shared/ai/localAgent.ts), carried on approval metadata (`providerMetadata.cherry.approval` alongside `commandPolicy`) instead of injecting `localPermissionOptions`, `availableDecisions`, `risk`, or `commandPolicy` into `part.input`. Remove `stripLocalPermissionEnvelope`, the `internalArgs` blacklist in [interactionProjection.ts](../../../../src/main/services/remoteAccess/interactionProjection.ts), the `localPermissionOptions` guard in `toolResponse.ts`, and [acpPermissionPolicy.ts](../../../../src/main/ai/runtime/acp/acpPermissionPolicy.ts)'s import of `shared/ai/externalTool.ts` (reading normalized command and path facts from ACP / `/tools` instead); strip legacy persisted `input.localPermissionOptions` only inside the single persistence read-boundary normalizer.
- **Out of scope — decision engine and security policy**: Leave `src/main/ai/toolApproval/*` (`commandPolicy`, `userDataSqliteGuard`, `dependencyGuard`, `browserToolPolicy`, `ToolApprovalRegistry`), [piApprovalFacts.ts](../../../../src/main/ai/runtime/piDurable/piApprovalFacts.ts) and `@cherrystudio/agent-behavior`, Claude Code permission hooks, host-authorization / unattended-denial / launch-bypass / Plan semantics in [acpPermissionPolicy.ts](../../../../src/main/ai/runtime/acp/acpPermissionPolicy.ts), and `AgentPermissionMode` product policy unchanged.

- **Renderer simplification**: `chooseTool.tsx`, `toolResponse.ts`, `AgentToolCallCard.tsx`, `PermissionRequestComposer.tsx`, `ReportArtifacts.tsx`, and `ToolBlockGroup.tsx` consume Tier 1/Tier 2 `@cherrystudio/agent-runtime/tools` and Tier 3 `custom` extensions through one exhaustive extensible renderer registry. Delete `ExternalTool.tsx` and remove all `externalTool` branches from Renderer.
- **Single persistence read-boundary compatibility and mobile wire boundary**: Consolidate legacy read normalization (`input.localAcpTool`, `input.externalTool`, `input.localPermissionOptions`, `ACP: ` prefixes, `builtin_*`, `data-acp-content`, `data-external-content`, `data-acp-session-message`, `data-agent-session-message`) into one read-boundary normalizer invoked when hydrating persisted messages (zero SQLite migration). Normalize text/image/audio/resource payloads onto standard AI SDK parts (`text`/`reasoning`/`file`) or one protocol-neutral resource part, and project parent-to-child subagent turns into standard messages at ingress. Keep mobile remote-access wire formatting isolated in `src/main/services/remoteAccess/`, projecting from canonical Tier 1 / Tier 2 (`generic`) records (using Tier 3 `fallback` automatically) plus the legacy read-boundary normalizer.

### Track 2 (P1): Unified CLI runtime descriptor and capability cleanup

Define one canonical descriptor per external CLI or local runtime inside its `@cherrystudio/agent-runtime-*/cli` entrypoint (or a shared descriptor entry for packageless presets), consolidating:

- Canonical `id` plus an explicit `legacyCliId` alias list for persisted `feature.code_cli.configs` and `agent_provider` compatibility (such as `codex` and `openai-codex`, `claude` and `claude-code`, `antigravity-acp` and `antigravity-cli`), eliminating `codeCliForLocalAgent.ts`.
- Executable and install metadata, absorbing [codeCliTools.ts](../../../../src/shared/data/presets/codeCliTools.ts).
- Config targets and launch bindings, absorbing `LOCAL_AGENT_MODEL_CONFIG` and `LOCAL_AGENT_LAUNCH_BINDINGS` from [localAgentModel.ts](../../../../src/shared/ai/localAgentModel.ts).
- Declared `modelSupport` (`endpoints: readonly EndpointType[]`, provider filter policy, `loginCapable`, `gatewayCapable`), removing `LOCAL_CLI_MODEL_ENDPOINTS`, collapsing `CodeCli | ModelConfiguredCli`, and turning [modelSupport.ts](../../../../src/renderer/services/cliConfig/modelSupport.ts) into a pure data-driven filter shared by both provider filtering and model filtering.
- Clean static runtime capabilities: remove the five `protocol === 'acp'`-equivalent booleans from `PROTOCOL_CAPABILITIES`, delegate protocol mechanics to `LocalRuntimeDriver` and live `LocalAgentSessionInfo`, collapse the split `runtimeCapabilities` override bag onto each descriptor (`supportsSessionRestoreCheck`, `supportsAudioInput`, `subscriptionUsagePolicy`, `modelPickerPolicy`, `compactionSummary`, `skillCommands`, `promptSuggestion`), and move Antigravity-specific `slashCommandUi` labels and icons out of [localAgents.ts](../../../../src/shared/data/presets/localAgents.ts) into a Renderer-owned command-presentation registry (or package UI adapter).
- Replace keyword-ban regexes in [acpBoundary.test.ts](../../../../src/shared/ai/__tests__/acpBoundary.test.ts) with structural boundary assertions covering forbidden Renderer imports, descriptor completeness, and absence of runtime-specific tool translation in Renderer.

### Track 3 (P2): Coherent domain naming and directory boundaries

After Tracks 1 and 2 stabilize contracts, consolidate file placement in pure-move PRs around three clear domain names:

| Domain | Scope and ownership | Target locations |
|---|---|---|
| `agent` | Cherry Studio Agent sessions, timeline, messages, permissions, built-in and external runtimes uniformly | `src/main/ai/agentSession/`, `src/main/ai/agents/`, `src/renderer/pages/agents/` |
| `localRuntime` | Local runtime execution, protocol drivers (`acp`, `codex`, `claude`, `cursor`), auth/account probes, launch overlays | `src/main/ai/runtime/`, `src/main/services/localRuntime/` (unifying `LocalAgentAuthService.ts`, `LocalAgentOverlayService.ts`, `localAgentCli.ts`) |
| `cliConfig` / `cliHost` | On-disk CLI configuration drafting and writing, binary discovery/installation, terminal launching, local-runtime settings UI | `src/shared/cliConfig/`, `src/main/services/cliHost/`, `src/renderer/pages/localAgents/` (unifying `pages/code/CodeCliPage.tsx` and `LocalAgent*.tsx`) |

### Stacked delivery sequence

| Layer | Scope | Status gate |
|---|---|---|
| Layer 1 | Proposed Spec PR (this Note triplet) | Spec PR baseline |
| Layer 2 | Track 1a: Canonical `@cherrystudio/agent-runtime/tools` three-tier contract, unified `ToolApprovalOption` / `ToolApprovalPrompt` contract, package and app built-in adapters (`builtin-tools`, `claude-code`, `pi-durable`, `codex`, `cursor`, `acp`), single persistence read-boundary normalizer | Unit tests per package, approval carrier, and normalizer |
| Layer 3 | Track 1b: Renderer canonical registry migration (including `PermissionRequestComposer.tsx`), removal of `ExternalTool.tsx` and runtime translation in `toolResponse.ts` / `chooseTool.tsx`, remote-access wire checks | Renderer, remote-access, and Electron tests |
| Layer 4 | Track 2: Unified CLI descriptor, data-driven `modelSupport.ts`, removal of `LOCAL_CLI_MODEL_ENDPOINTS` / `codeCliForLocalAgent.ts` / `PROTOCOL_CAPABILITIES` redundancy / preset `slashCommandUi`, structural boundary tests | Main, shared, and renderer tests |
| Layer 5 | Track 3: Pure-move directory and naming cleanup across `agent`, `localRuntime`, and `cliConfig`/`cliHost`, plus transitioning this Spec to `implemented/` | Full affected checks and `agent-notes:check-transition` |

## Alternatives considered

- **Standardizing all runtimes onto `ExternalToolPresentation`**: Rejected because forcing Claude Code, Pi Durable, and Codex through `ExternalTool.tsx` degrades rich typed UX (`Edit`, `MultiEdit`, `Read`, `Bash`, `TodoWrite`, `AskUserQuestion`, `Subagent`) into generic ACP cards and bakes ACP's protocol structure into every renderer component.
- **Destructive SQLite migration rewriting legacy `localAcpTool`, `externalTool`, and `data-acp-*` rows**: Rejected because mutating historical JSON across existing user databases introduces upgrade/downgrade risk when one deterministic persistence read-boundary normalizer handles all legacy shapes cleanly.
- **Renaming Pi Durable wire tool names (`read` to `Read`) at the model boundary**: Rejected because Pi's lowercase tool names double as `disabledTools` write-back IDs and approval policy keys (`D8`); presentation mapping belongs in projection, not wire tool identity.
- **Shipping all three tracks in a single PR**: Rejected because mixing schema/package changes with renderer rewiring and large directory renames obscures git blame and makes review and rollback brittle.

## Acceptance criteria

- AC1 — Harness-neutral canonical tool schemas (`core` and structured `generic` primitives) plus the namespaced `custom` envelope live in `@cherrystudio/agent-runtime/tools` with zero `@anthropic-ai/claude-agent-sdk` or Cherry application dependencies, and Renderer tool modules import neither `@anthropic-ai/claude-agent-sdk` nor `@cherrystudio/agent-runtime-*-acp`. (verification: unit)
- AC2 — App-owned built-in tools and the Claude Code, Pi Durable, Codex, Cursor, and ACP packages each project native tool calls into `@cherrystudio/agent-runtime/tools` (`core`, structured `generic`, or namespaced `custom` with mandatory `generic` fallback) inside their own package boundaries while preserving runtime-native wire tool names for approval and `disabledTools` policies. (verification: unit)
- AC3 — Renderer tool dispatch, cards, approval previews, and artifact extraction (`chooseTool`, `toolResponse`, `AgentToolCallCard`, `PermissionRequestComposer`, `ReportArtifacts`) route solely through the unified extensible canonical tool registry with no `PI_AGENT_TRANSPORT` translation, no `CHERRY_RUNTIME_TOOL_RENDER_NAMES` remapping, and no `externalTool` or `ExternalTool.tsx` parallel pipeline. (verification: renderer)
- AC4 — ACP and Codex file reads, edits, searches, shell executions including incremental terminal output, and user questions render with the same Tier 1 canonical tool cards and artifact previews as Claude Code and Pi Durable, while harness-unique and unknown third-party tools render via Tier 2 structured `generic` blocks or Tier 3 `custom` cards with `generic` fallback. (verification: Electron)
- AC5 — Tool approval requests carry one unified `@cherrystudio/agent-runtime` option/prompt contract via approval metadata (`providerMetadata.cherry.approval`) without polluting `part.input`, `PermissionRequestComposer` renders canonical tool previews, `acpPermissionPolicy` stops importing `externalTool`, and existing approval/security decision engines (`toolApproval/*`, `piApprovalFacts`, `acpPermissionPolicy` authorization semantics, `AgentPermissionMode`) remain unchanged. (verification: unit and renderer)
- AC6 — Historical SQLite records containing `input.localAcpTool`, `input.externalTool`, `input.localPermissionOptions`, `ACP: ` prefixes, `builtin_*`, `data-acp-content`, `data-external-content`, `data-acp-session-message`, and `data-agent-session-message` normalize through one persistence read boundary and render without a destructive SQLite migration. (verification: unit and Electron)
- AC7 — Paired mobile remote-access queries, journals, and approval projections continue emitting compatible wire payloads from canonical Tier 1 / Tier 2 (`generic`) records (and Tier 3 `fallback`) plus legacy persisted records without bumping the mobile protocol. (verification: unit)
- AC8 — Every external CLI or local runtime declares its canonical identity, legacy preference alias, install metadata, config targets, launch binding, and `modelEndpoints` in one unified descriptor, removing `LOCAL_CLI_MODEL_ENDPOINTS` and executable-based reverse lookup (`codeCliForLocalAgent`). (verification: unit)
- AC9 — Provider and model filtering in `modelSupport` is data-driven from the unified descriptor registry with no duplicated per-tool rules between `CLI_TOOL_PROVIDER_MAP` and `modelSupportsCliTool`, while preserving existing `feature.code_cli.configs` preferences via read-boundary ID aliases. (verification: unit and renderer)
- AC10 — The five `protocol === 'acp'`-equivalent booleans in `PROTOCOL_CAPABILITIES` are removed, static runtime capabilities live uniformly on each descriptor without a split `runtimeCapabilities` override bag, and preset-specific slash-command UI labels and icons are removed from `src/shared/data/presets/localAgents.ts`. (verification: unit and renderer)
- AC11 — Structural boundary tests enforce package import boundaries and unified descriptor and `/tools` schema invariants rather than keyword-only regex bans, failing if Renderer reintroduces runtime-specific tool translation or direct runtime package imports. (verification: unit)
- AC12 — Main, Shared, and Renderer modules for external CLI hosts and local runtimes follow the documented `agent`, `localRuntime`, and `cliConfig` directory and naming boundaries with no cross-named `codeCli` or `localAgent` stragglers. (verification: unit and Electron)
- AC13 — The bilingual Spec triplet, cross-links to partially superseded notes, and repository documentation governance checks pass cleanly. (verification: docs gate)

## Risks

- **Streaming terminal output scaling**: Replacing `part-tool-terminal` mutation of `input.externalTool.terminals` with canonical `shell` incremental output must preserve O(1) live-part append complexity so large timelines comply with `AC7` of [Desktop agent runtime capabilities](2026-11-26-desktop-agent-runtime-capabilities.md).
- **Legacy persistence fixture gaps**: Any uncaptured historical payload variant (`ACP: Terminal`, `ACP: Write`, `localAcpTool`, `externalTool`, `builtin_*`, `data-acp-*`) across main timeline and subagent right-pane projections will fail to render once `ExternalTool.tsx` is deleted unless covered by read-boundary fixture tests first.
- **Preference and deep-link ID compatibility**: Collapsing `CodeCli` and local-runtime IDs (`openai-codex` vs `codex`, `claude-code` vs `claude`, `antigravity-cli` vs `antigravity-acp`) must preserve existing `feature.code_cli.configs`, `agent_provider`, and deep-link routing through explicit alias normalization.
- **Mobile wire coupling**: Deleting `ExternalToolPresentation` before migrating `src/main/services/remoteAccess/` projection helpers would silently alter payloads received by paired mobile clients.
- **Mixed-diff review risk**: Blending Track 3 file moves into functional layers breaks git rename detection and obscures behavioral review; keep Track 3 strictly as pure-move PRs.
