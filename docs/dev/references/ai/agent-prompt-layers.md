---
description: Precedence and lifecycle of agent prompt sources — System Prompt, workspace system.md, SOUL.md persona, and variables
sources:
  - src/main/ai/agents/prompt
  - src/main/ai/runtime
  - src/main/ai/runtime/claudeCode/settingsBuilder.ts
  - src/main/ai/runtime/claudeCode/identityHooks.ts
  - src/main/ai/runtime/pi/identityExtension.ts
  - src/main/ai/agents/bootstrap.ts
  - src/main/ai/memory/MemoryMigrationService.ts
  - src/main/ai/agentSession/AgentSessionRuntimeService.ts
---

# Agent Prompt Layers

Agent conversations combine several independently stored prompt sources. They are not synchronized because each source has a different scope and lifecycle.

## Source contract

| Priority | Source | Storage | Scope and lifecycle |
|---:|---|---|---|
| 1 | Platform and runtime safety constraints | Application and runtime code | Non-overridable runtime policy; materialized with the connection |
| 2 | Agent System Prompt | `agent.instructions` in Agent configuration | Authoritative role, goals, capability scope, and behavioral constraints; applies from the next fresh model turn after save |
| 3 | Workspace Instructions | `<workspace>/system.md` plus runtime-native `CLAUDE.md` / scoped `AGENTS.md` context | For open Agents, an explicit `system.md` replaces the runtime's native base, including when the file is empty |
| 4 | Agent Persona | `<agent-data>/SOUL.md` | Persistent name, personality, tone, and communication style across workspaces |

Lower-priority guidance still applies when it does not conflict with a higher-priority source. `USER.md`, managed memory, and retrieved knowledge are context rather than behavioral authority. This hierarchy is injected only when `agent.instructions` resolves to non-blank content. Agents without a configured System Prompt retain the legacy role-discovery and role-bearing `SOUL.md` fallback instead of receiving a hierarchy that points to a missing authority source.

The hierarchy is an explicit instruction contract provided to the model, not a deterministic enforcement or security boundary; application and runtime hooks independently enforce hard runtime and tool-safety constraints. Prompt composition still preserves existing workspace and `SOUL.md` content verbatim. This change does not structurally remove legacy role text, so resolving conflicts remains model-mediated rather than guaranteed.

Remote MCP skill instructions enter as origin-labeled tool results, not System
Prompt authority or local skill installations. Their tool approval and
integrity boundary is described in [MCP Skills Client](./mcp-skills-client.md).

## System Prompt authoring

Assistant and Agent editors both call the field **System Prompt** and expose variable insertion, resolved preview, generation, and polishing. Their storage and runtimes remain different: Assistant stores `assistant.prompt`; Agent stores `agent.instructions`. The editor's resolved preview is display-only: unresolved source text is persisted, and Main resolves it independently when materializing a connection.

For Agents, `buildAgentPrompt` resolves a non-blank configured System
Prompt and wraps it in `<agent_instructions>` for every registered runtime.
Workspace and persona content remain present, but they cannot redefine the
Agent role. When the configured value is blank, neither that wrapper nor the
precedence hierarchy is injected.

## Workspace Instructions

For open Agents, an explicit `system.md` selects a custom base across runtimes,
including an empty custom base when the file is empty. The common prompt builder
skips the file lookup for sealed Agents. Each driver maps the common
`{ base, append }` result into its SDK: Claude Code uses its preset/custom base,
Pi uses system/append overrides. Runtime-
native workspace context can still load according to that driver's trust
boundary. Cherry-owned persona, memory, workspace-path, security, citation,
artifact, create-tool, and language guidance is appended independently of the
base. The shared `agents/prompt/` module builds tool instructions from references
provided by the runtime. Those references follow the session's role, channel
binding, and disabled tools. Configuration instructions list public argument
names with optional ones marked because `codemode` does not show tool signatures.
Internal approval fields stay out of the generated instructions. Claude Code calls `mcp__cherry-tools__…` directly. Pi and
Pi Durable take theirs from `resolvePiToolCallForm`, which follows the session's
actual exposure: `tools.mcp__cherry_tools__…()` inside `codemode` while codemode
is enabled; otherwise, on Pi Durable only, a direct call after `tool_search`
loads the tool, because Durable defers MCP tools while Pi exposes them to
codemode only and leaves `tool_search` inactive. With no path left, the
guidance that names those tools is omitted.

Pi and Pi Durable send the current workspace path in a `<cwd>` section.
The Agent editor shows the workspace path as read-only. A preview opened from
a conversation uses that session's workspace. The catalog uses the Agent's
latest session or the system workspace.

All three Agent runtimes use the same editor for the Cherry-owned prompt blocks
they assemble. Each Agent can replace its editable blocks using
`configuration.prompt_overrides`, keyed by `EDITABLE_PROMPT_SECTIONS`.
`buildAgentPrompt` and `buildDurablePrompt` substitute an override only for a
block the current settings generate. A replaced live block follows its data
again when the override is removed. Updates patch individual blocks, so two
windows saving different blocks keep both. Identity is edited through
`SOUL.md`, `USER.md`, and `FACT.md`.

MCP server instructions come from connected servers and remain outside the
Agent editor. The editor also leaves out SDK-owned prompt text. In Claude Code,
the native system prompt can be disabled per Agent. Cherry guidance and the
workspace instructions still apply. Changing the switch or a prompt override
rebuilds the warm Claude Code connection before its next turn.

## Persona and onboarding

Creating an Agent preserves an empty System Prompt; it does not supply a generic
role. Having a configured System Prompt selects the kind of onboarding, not
whether onboarding is complete. `bootstrap_completed: true` skips onboarding,
`false` explicitly restarts it, and an absent flag uses substantial existing
`SOUL.md` content as the legacy completion signal.

`SOUL.md` is not a replica of Agent configuration. With a configured System Prompt, bootstrap may create or edit it only to record the Agent's name, personality, tone, and communication style; it must not discover, restate, or replace the configured role. Without a configured System Prompt, bootstrap preserves the legacy flow and may discover and store the role in `SOUL.md`. Bootstrap records user context in `USER.md` in both modes.

Saving Agent configuration never writes `SOUL.md`, and editing `SOUL.md` never writes `agent.instructions`. Existing custom files are preserved.

The memory context tells the Agent to apply its loaded persona in replies and
introductions, personalize responses with the user profile, and consult durable
facts when recalling decisions. The stable system prompt supplies the identity
application rules and absolute storage paths; mutable file contents are loaded by runtime hooks.

The legacy `agent-memory` MCP server is no longer mounted. FACT and JOURNAL
remain history, with no new writes or journal searches. Shared access controls
do not disable SOUL.md or USER.md. Independent graph-memory MCP remains available.

Before each new turn, the harness checks `SOUL.md` and `USER.md` in Agent storage
and delivers a complete `<agent_identity>` snapshot. Until private FACT migration
completes, the snapshot also supplies readonly legacy facts. This does
not depend on the model choosing a Read tool or a skill. Creation, edits,
clearing, and deletion take effect on the next turn of a reused connection.
Empty sections explicitly withdraw previous contents, including those preserved
in conversation summaries. The latest snapshot remains subordinate to the Agent
System Prompt and current user instructions.

Claude Code supplies identity through `UserPromptSubmit.additionalContext`,
deduplicated per connection, and reloads it through `SessionStart` after native
compaction or session restoration. Pi updates the `agent_identity` system section
in `before_agent_start` and refreshes it in `context_with_system`, including
after migration and compaction. Neither path rebuilds a connection solely because
an identity file changed. Changes made during an active turn are picked up at the
next turn boundary; workspace prompt files retain their existing lifecycle.

The shared-memory layer adds a separate `<cherry_memory>` reference through
`memoryPrompt.ts`. Main derives scope from the live session and entity settings.
It reads only the eligible shared and Agent-private `MEMORY.md` entries, labels
truncation, and does not follow topic links. Pi replaces the named `cherry_memory`
section in `context_with_system` before each model call, including calls after
compaction. Claude Code includes the reference in the existing prompt-submit and
session-start hooks. An empty reference withdraws earlier memory guidance; data
already sent to a provider cannot be retracted.

`memory_search` returns bounded `<cherry_recall>` excerpts as tool results only
when the model requests historical evidence. The model chooses keywords and can
expand a returned conversation/message pair. All reads stay within the same
Assistant or Agent and selected branches. No prompt hook searches automatically.
Entry snapshots are cached by product conversation and scope until restart;
ordinary writes are picked up by new conversations. Explicit corrections refresh
the cached entry within the current conversation; historical recall includes known
correction relationships. Authorization and runtime
isolation checks remain live. See [Memory Feature Overview](../memory/overview.md).

Persistent Assistant chat creates a main-only `memoryContext`; temporary chat,
auxiliary requests, and headless prompt streams do not. Opted-in Assistants reuse
the shared entry snapshot in `prepareStep`, after the context-compaction hooks. For
Responses endpoints, Cherry's generated `instructions` mirror is refreshed too.
The reference does not grant controlled file tools or confirm a save. Pi's
separate native adapter provides full memory reads and receipt-bound writes and
edits. Claude Code adapts native Read, Write and Edit through working copies and
MemoryService commits, retaining read receipts in Main. Its native file guard
rejects uncontrolled access to managed files, working copies and backups.
Private memory is activated only after FACT migration checks preservation and
records completion. Warm connections withdraw the old facts snapshot after cutover.

## Update and variable lifecycle

Saving `agent.instructions` invalidates the connection rebuild signature. Changes to `app.user.name` and the effective connection model name also invalidate it because they affect `{{username}}` and `{{model_name}}`. An idle stale connection closes eagerly; a live response finishes with its captured prompt; the next fresh model turn rebuilds and sees the saved value.

System Prompt variables are resolved by `buildAgentPrompt` when an Agent
runtime connection is created or rebuilt. `{{model_name}}` uses the effective connection model name: the session override
when configured for an interactive turn, otherwise the Agent default. Headless
(scheduled or responder-less) runs use the Agent default and ignore session
overrides. Volatile values such as `{{date}}`, `{{time}}`,
and `{{datetime}}` remain connection snapshots until another rebuild; they do
not force a rebuild every turn.

## Implementation map

- `src/main/ai/agents/prompt` owns shared precedence, variable materialization, and the `{ base, append }` contract.
- Runtime drivers under `src/main/ai/runtime/{claudeCode,pi,piDurable}/` map that contract into their SDK/composition.
- `src/main/ai/agents/prompt/promptContext.ts` owns workspace base selection and persona/memory context.
- `src/main/ai/runtime/claudeCode/identityHooks.ts`, `src/main/ai/runtime/pi/identityExtension.ts` and `src/main/ai/runtime/piDurable/durableDesktop.ts` deliver live identity through native hooks or prompt sections.
- `src/main/ai/agents/bootstrap.ts` owns first-run persona and user onboarding guidance.
- `src/main/ai/agentSession/AgentSessionRuntimeService.ts` owns next-turn connection reconciliation.
