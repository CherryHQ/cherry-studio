# Agent Note: Built-in plugin tool catalog for the Agent edit dialog

Status: implemented

English | [中文](2026-12-24-agent-builtin-plugin-tool-catalog.zh.md)

The [first-release proposal](../../proposed/simplification/2026-12-29-plugin-contribution-declarations.md) would replace full inventory parity with checks on user-configurable tools and groups. Synchronous settings, runtime policy and saved choices stay in scope here.

## Problem

The Agent edit dialog built its Built-in tools list from per-runtime catalogs (`AgentRuntimeCapabilities.builtinTools`). Claude Code's registry included hand-copied in-process MCP tools from built-in plugins, while Pi Durable listed only its native tools and borrowed the two `kb_*` rows from Claude Code's catalog. Built-in plugin tools such as web search, image generation, schedules and Gen UI therefore appeared in one runtime's list or none, even though the session policy already applied per-Agent `disabledTools` to all of them. Adding a plugin tool or a runtime did not update the dialog consistently.

## Decision

The edit-dialog catalog is composed from two owners instead of per-runtime capability lists:

- Runtime-native tools come from `src/shared/ai/agentNativeTools.ts` (Claude SDK native tools and Pi's `PI_BUILTIN_TOOLS`), excluding MCP tools.
- Built-in plugin tools come from `src/shared/ai/builtinPluginTools.ts`, which declares every tool contributed by `builtinAgentPlugins` with its exposure (`user` / `internal`), category, knowledge-scope requirement, global preference and settings path. Browser and Computer Use are declared as grouped rows.
- The renderer's `getAgentBuiltinTools` composes runtime-native rows and user-facing plugin rows; `BuiltinToolsField` no longer hard-codes Browser and Computer Use. Both runtimes now show the same built-in plugin tools and write canonical `mcp__server__tool` ids into `disabledTools`.
- `gen-ui/render_ui` is now part of the Agent tool list. The global `chat.gen_ui.enabled` switch still controls availability (the row is inactive when it is off), while an Agent can opt out through `disabledTools`.
- A main-process test checks that the shared catalog matches every non-automation tool and group declared by the built-in plugin manifests.

## Alternatives considered

- **Keep per-runtime catalogs and add the missing plugin tools to each.** This repeats the drift that caused the bug and keeps plugin ownership split across three places.
- **Project the catalog from main through IpcApi.** This would make the plugin manifests the only source, but adds an asynchronous renderer load path and IPC contract for static metadata; the shared catalog plus manifest parity test keeps the edit dialog synchronous.
- **Remove in-process MCP entries from the Claude Code tool registry now.** Claude Code's `resolveDisallowedTools` still uses those entries to block disabled plugin tools, so they remain for policy until that filtering is moved to the plugin layer.

## Consequences

- Adding or removing a built-in plugin tool requires updating `builtinPluginTools.ts`; the parity test fails when the two drift.
- The Agent edit dialog and creation summary count plugin tools consistently across runtimes; grouped Browser/Computer Use rows stay outside the summary count, matching the previous behavior.
- The earlier "global switch only" choice for Gen UI is relaxed for Agent sessions: the global switch remains, and per-Agent opt-out is available. The Gen UI note records the update.
- Claude Code's registry still contains duplicated plugin MCP entries for policy; consolidating them is a follow-up.

## Verification

- AC1 — `pnpm exec vitest run src/main/services/plugins/__tests__/builtinPluginTools.test.ts`: the shared catalog matches every built-in plugin manifest tool and Browser/Computer Use group.
- AC2 — `pnpm exec vitest run src/shared/ai/__tests__/agentRuntimeCapabilities.test.ts src/renderer/components/resourceCatalog/dialogs/components/__tests__/builtinTools.test.ts src/renderer/components/resourceCatalog/dialogs/components/__tests__/BuiltinToolsField.test.tsx`: runtime-native lists stay intact, both runtimes include built-in plugin tools, knowledge tools appear only with a knowledge binding, and switches write the expected `disabledTools` ids.
- AC3 — `pnpm exec vitest run src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx`: Agent create/edit flows and capability summaries keep their existing counts and behavior.
