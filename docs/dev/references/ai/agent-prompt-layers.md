---
description: Precedence and lifecycle of agent prompt sources — System Prompt, workspace system.md, SOUL.md persona, and variables
sources:
  - src/main/services/plugins/builtin
  - src/main/services/plugins/builtinAgentPlugins.ts
  - src/main/ai/agents/prompt
  - packages/plugin-sdk/src/server/agent/index.ts
  - src/main/ai/runtime
  - src/main/ai/runtime/claudeCode/settingsBuilder.ts
  - src/main/ai/runtime/claudeCode/identityHooks.ts
  - src/main/ai/runtime/piDurable/durableDesktop.ts
  - src/main/ai/agents/bootstrap.ts
  - src/main/ai/agents/sharedUserProfile.ts
  - src/main/ai/agents/sharedUserProfileEligibility.ts
  - src/main/ai/agents/createAgent.ts
  - src/main/ai/mcp/servers/agentMemory.ts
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

Lower-priority guidance still applies when it does not conflict with a higher-priority source. `USER.md`, `memory/FACT.md`, journal entries, and retrieved knowledge are context rather than behavioral authority. This hierarchy is injected only when `agent.instructions` resolves to non-blank content. Agents without a configured System Prompt retain the legacy role-discovery and role-bearing `SOUL.md` fallback instead of receiving a hierarchy that points to a missing authority source.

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
boundary. Cherry appends persona, memory, workspace-path, security, citation,
and language guidance independently of the base.

Workspace, Files, Web Search, Knowledge Base and Gen UI
contribute editable tool guidance through their built-in plugin declarations. Claude Code receives each resolved section through
its owning domain MCP server (`workspace`, `files`, `web-search`, `knowledge`, `gen-ui`) in `InitializeResult.instructions`. Pi renders the same sections
in its host prompt with Pi call names. Native chat tools reuse the applicable
Web Search, Knowledge Base and Gen UI sections. Web Search and Knowledge Base
share one citations section. It names only the available lookup tools, including
deferred first-party tools. A client replacement with the same name does not
inherit the citation contract. Native search still receives the current date
when the local Web Search plugin is disabled. The prompt editor retains the original section
keys and overrides, including an empty replacement. Schedules supplies its own
cron instructions independently of Agent Management. Tool references follow
the session's role, channel binding, and disabled tools. Direct Claude tools and Pi Durable tools loaded
via `tool_search` expose argument schemas through their tool definitions.
Only `codemode` needs compact public configuration signatures in the prompt.
Configuration and artifact guidance share one discovery hint in the first
available section without a user override.
Internal approval fields stay out of the generated instructions. Claude Code calls `mcp__<domain>__…` directly (for example `mcp__workspace__…`, `mcp__knowledge__…`, `mcp__files__…`). Pi and
Pi Durable take theirs from `resolvePiToolCallForm`, which follows the session's
actual exposure: `tools.mcp__<domain_underscored>__…()` inside `codemode` while codemode
is enabled; otherwise, on Pi Durable only, a direct call after `tool_search`
loads the tool, because Durable defers MCP tools while Pi exposes them to
codemode only and leaves `tool_search` inactive. With no path left, the
guidance that names those tools is omitted. The Inline UI section is the exception:
`render_ui` carries the always-load key, so Pi Durable offers it upfront and the
section names a direct call on every runtime. Scripts cannot call it. The Pictures
section names no tool. It appears when the session can reach `web_search` or
`web_fetch` and has no linked channel, whatever the Inline UI switch says.

Pi and Pi Durable send the current workspace path in a `<cwd>` section.
Pi Durable also sends the user's local date, weekday and time zone in a
`<current_date>` section, to roots and isolated subagents. The harness sends a
section again only when its value changes, so the date patches at most once a
day. On a provider without mid-conversation system messages, that patch
rewrites the system prompt, and the conversation's prompt cache rebuilds once.

Plugins add workspace context through `agentContextProviderHook`
(`@cherrystudio/plugin-sdk/server/agent`). `buildAgentPrompt` collects it for
open Agents on Cherry's managed Agent runtimes (`claude-code`, `pi`, and
`pi-durable` — not local Codex, local Claude, or ACP connections) as the
read-only `plugin_context` live block, one `<plugin_context id="…">` section
per item ordered by id; sealed built-in Agents (`environment: 'sealed'`, such as
Cherry Support and Cherry Doctor) and `system` workspaces
(`AGENT_WORKSPACE_TYPE.SYSTEM`) skip collection across all runtimes. Each
plugin has a 1.5-second deadline. On failure or timeout, a hook declaring
`onError: 'pass'` skips only its own contribution. A hook declaring
`onError: 'deny'` rejects collection and stops prompt construction. On Pi Durable,
`buildDurablePrompt` passes `pluginContext: null` to `buildAgentPrompt` and
supplies `plugin_context` as an untagged live `PromptSection` (returning an
empty string for open Agents in user workspaces when no plugin contributes so
the section keeps a stable slot before `instructions`), so the harness re-collects
it before each
model request — including idle and native queued follow-ups — and emits a
single-section patch across absent-to-present and present-to-absent transitions
without rewriting unrelated system sections, rebuilding `instructions`, or
re-resolving connection-scoped prompt variables.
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

The Onboarding plugin contributes the optional first-run instructions and the
`complete_bootstrap` and `reset_bootstrap` actions on `config`. Agent Management
contributes rename, status and channel actions. Disabling either plugin keeps
the other actions available. Existing connections check the action owner again
before execution. Turning off Onboarding preserves each Agent's completion state.

Creating an Agent preserves an empty System Prompt; it does not supply a generic
role. Having a configured System Prompt selects the kind of onboarding, not
whether onboarding is complete. `bootstrap_completed: true` skips onboarding,
`false` explicitly restarts it, and an absent flag uses substantial existing
`SOUL.md` content as the legacy completion signal.
The Agent editor exposes an explicit per-Agent opt-out (`bootstrap_disabled: true`)
that suppresses onboarding regardless of `bootstrap_completed` or where a conversation branch starts.

`SOUL.md` is not a replica of Agent configuration. With a configured System Prompt, bootstrap may create or edit it only to record the Agent's name, personality, tone, and communication style; it must not discover, restate, or replace the configured role. Without a configured System Prompt, bootstrap preserves the legacy flow and may discover and store the role in `SOUL.md`. Bootstrap records user context in `USER.md` in both modes.

When an Agent is created through the desktop creation command (`ai.agent.create`, the only entry point that opts in — model-tool creation does not), the newest still-active sibling Agent with a substantive (non-template) `USER.md` is recorded as its deferred inheritance source in `shared_user_profile_source_agent_id` (creation-only: `z.never()` in the update DTO and rejected on PATCH); no content is copied into the new Agent, whose `USER.md` stays an empty placeholder. Built-in Agents, Agents created with channels, and Agents bound to a channel now, with channel-linked sessions on record, or carrying the durable `ever_channel_linked` configuration marker written at first channel-session activation and when a channel holding conversations is deleted (and backfilled once for pre-marker channel conversations by the `agentChannelLinkedProvenance` seeder, which derives candidates from recorded channel sessions, legacy channel default sessions, and surviving sessions the channel handler named `Channel session` for channels deleted before upgrading, not mere bindings) are never sources — their profiles may have been written from external participants' onboarding answers, and the marker survives channel/session deletion — and creation records no source when none qualifies or resolution fails. On the new Agent's first desktop bootstrap, the recorded source is revalidated against current database state (still active, non-built-in, never channel-linked; failing closed — a source trashed, deleted, or channel-linked since creation is neither presented nor named for write-back) and its profile is read back from the sibling (only through a real, non-symlink source directory under the Agents data root) and presented for confirmation (a substantive own `USER.md` from an earlier setup is likewise confirmed from the identity snapshot) instead of asking name, address, timezone, and communication preferences again, while persona discovery still runs; confirming writes the new Agent's own `USER.md`. Channel-linked sessions receive no inherited profile at all: no confirmation, no source content or path in the bootstrap block, and the identity snapshot withholds `USER.md` while the inherited profile is unconfirmed, so binding an Agent to a channel later cannot surface a copied profile externally. The same withholding applies in every session of a currently channel-bound Agent (fail-closed on lookup errors): session classification alone is not the delivery boundary, because headless scheduled-task and MCP-event runs execute in desktop-classified sessions whose output can still reach channel subscribers; unbinding restores desktop confirmation. An explicit bootstrap opt-out (`bootstrap_disabled`) suppresses the confirmation block entirely and settles the Agent like completion for withholding, so its own `USER.md` is supplied normally. A bootstrap-block override saved from the desktop editor while the profile is unconfirmed is ignored in channel-linked and channel-bound sessions, which keep the generated bootstrap. Source eligibility and recipient channel binding are connection-rebuild facts for both runtimes, so a warm connection rebuilds on the next turn after either changes. Corrections apply to the new Agent only by default; the prompt names the source `USER.md` as an opt-in write-back target only when the user explicitly asks to update other Agents, and never for channel-linked sessions. Agents without a substantive profile or recorded source keep the full item-by-item user questions.

Saving Agent configuration never writes `SOUL.md`, and editing `SOUL.md` never writes `agent.instructions`. Existing custom files are preserved.

The Workspace plugin supplies the identity and storage guidance. Claude Code receives
the resolved `memories` section through `workspace` during MCP initialization.
Pi uses the same section in its host prompt. Runtime hooks load the mutable
identity files separately, even when the tool is unavailable.

The `workspace` MCP server owns memory tool instructions: updating durable
facts, appending events, and searching journal history. Each runtime connection
gets an in-process protocol instance bound to its Agent's storage. The per-Agent
memory tool restriction leaves identity snapshots intact. Disabling the global
Memory plugin also removes the memory prompt and withdraws FACT.md from new
snapshots. SOUL.md and USER.md still provide persona and profile context.
Neither switch deletes stored files.

Before each new turn, the harness checks `SOUL.md`, `USER.md`, and `memory/FACT.md`
in Agent storage and delivers a complete `<agent_identity>` snapshot — except that
a channel-linked session — and every session of a currently channel-bound
Agent — withholds the `USER.md` section while an inherited profile is
unconfirmed on desktop (see above). This does
not depend on the model choosing a Read tool or a skill. Creation, edits,
clearing, and deletion take effect on the next turn of a reused connection.
Empty sections explicitly withdraw previous contents, including those preserved
in conversation summaries. The latest snapshot remains subordinate to the Agent
System Prompt and current user instructions.

Claude Code supplies identity through `UserPromptSubmit.additionalContext`,
deduplicated per connection, and reloads it through `SessionStart` after native
compaction or session restoration. Pi updates the `agent_identity` system section
in `before_agent_start`; its native section diffing preserves unchanged context
and replaces changed content. Neither path rebuilds a connection solely because
an identity file changed. Changes made during an active turn are picked up at the
next turn boundary; workspace prompt files retain their existing lifecycle.

## Update and variable lifecycle

Saving `agent.instructions` invalidates the connection rebuild signature. Changes to `app.user.name` and the effective connection model name also invalidate it because they affect `{{username}}` and `{{model_name}}`. An idle stale connection closes eagerly; a live response finishes with its captured prompt; the next fresh model turn rebuilds and sees the saved value.

System Prompt variables are resolved by `buildAgentPrompt` when an Agent
runtime connection is created or rebuilt. `{{model_name}}` uses the effective connection model name: the session override
when configured for an interactive turn or a cross-session delivery, otherwise
the Agent default. Other headless runs, including scheduled turns, use the Agent
default and ignore session overrides. Volatile values such as `{{date}}`, `{{time}}`,
and `{{datetime}}` remain connection snapshots until another rebuild; they do
not force a rebuild every turn.

## Implementation map

- `src/main/ai/agents/prompt` owns shared precedence, variable materialization, and the `{ base, append }` contract.
- Runtime drivers under `src/main/ai/runtime/{claudeCode,piDurable}/` map that contract into their SDK/composition.
- `src/main/ai/agents/prompt/promptContext.ts` owns workspace base selection and persona/memory context.
- `src/main/ai/runtime/claudeCode/identityHooks.ts` and `src/main/ai/runtime/piDurable/durableDesktop.ts` deliver live identity through native hooks or prompt sections.
- `src/main/ai/agents/bootstrap.ts` owns first-run persona and user onboarding guidance, including confirmation of an inherited user profile.
- `src/main/ai/agents/sharedUserProfile.ts` resolves the newest substantive sibling `USER.md` at creation; `createAgent.ts` records it as the new Agent's deferred inheritance source without copying its content.
- `src/main/ai/agentSession/AgentSessionRuntimeService.ts` owns next-turn connection reconciliation.
