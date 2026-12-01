# Agent Note: Runtime Selection During Agent Creation

Status: implemented

English | [中文](2026-12-01-agent-create-runtime.zh.md)

## Problem

Internal feedback from Cherry Studio 2.2.3 asked for a way to choose an Agent's run mode during creation or switch it after creation. The creation wizard used Pi Durable for every Agent it created. [Issue #25148](https://github.com/CherryHQ/cherry-studio/issues/25148)

## Decision

- The automatic creation entry and the manual creation wizard offer Claude, Pi, and Pi Durable. Pi Durable remains the default. Runtime selection is available only during creation.
- Agents of type `local` use the dedicated local Agent entry. That entry supplies the runtime binding required by creation validation, which requires local Agents to own their model and resources. [AgentService.ts](../../../../src/main/data/services/AgentService.ts)
- The new control binds the existing `agentType` form field. The existing creation command builder maps it to `type`. `AGENT_RUNTIME_CAPABILITIES` continues to determine wizard steps, supported permission modes, model compatibility, and the built-in tool catalog. [Creation command](../../../../src/shared/ai/agentCreateCommand.ts) · [Runtime capabilities](../../../../src/shared/ai/agentRuntimeCapabilities.ts)

## Alternatives considered

- A fixed Pi Durable runtime keeps the wizard simpler and leaves users unable to select Claude or Pi. Line 68 says, “Agents are created on the Pi Durable runtime with no runtime choice, as today.” Creation-time selection conflicts with that requirement. [Resource auto-create Spec](../../proposed/feature/2026-11-12-resource-auto-create.md)
- Switching after creation would require compatibility rules for existing sessions and runtime-specific settings. The runtime row remains removed from the edit dialog in line with the edit-pages Spec. Its broader direction on line 78 says, “the product is moving to one model per Agent and no runtime choice.” Creation-time selection conflicts with that direction, and maintainers retain the decision on how to reconcile it. [Resource edit-pages Spec](../../proposed/feature/2026-11-12-resource-edit-pages.md)

## Consequences

Switching runtimes within a single creation draft clears an incompatible model. The existing default-model logic can then fill in a compatible default. An unsupported Agent permission mode falls back to the target runtime's creation default, and unsupported channel permission overrides return to inheritance. Disabled tool entries absent from the target runtime's catalog are removed. The browser control and computer use switches carry over. Users may need to select a model again or reapply settings if they switch back. [Creation wizard](../../../../src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx)

## Verification

- AC1 — Round 1 creation UI and wizard tests covered runtime selection, creation submissions, and draft compatibility on runtime changes. All 3 files and 81 tests passed.
- AC2 — Round 1 affected renderer consumer tests passed in 6 files (45 tests).
- AC3 — Round 1 shared creation command tests verified command mapping. All 9 tests in 1 file passed.

In round 1, `pnpm typecheck` exited 0 and `pnpm i18n:check` passed.

Electron launch in this checkout was denied by the sandbox (`sandbox_apply: Operation not permitted`). No live UI verification was performed.
