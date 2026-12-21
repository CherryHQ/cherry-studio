---
description: Precedence and lifecycle of agent prompt sources — System Prompt, workspace system.md, SOUL.md persona, and variables
sources:
  - src/main/ai/agents/prompt
  - packages/plugin-sdk/src/server/agent/index.ts
  - src/main/ai/runtime
  - src/main/ai/runtime/claudeCode/settingsBuilder.ts
  - src/main/ai/runtime/claudeCode/identityHooks.ts
  - src/main/ai/runtime/piDurable/durableDesktop.ts
  - src/main/ai/agents/bootstrap.ts
  - src/main/ai/mcp/servers/agentMemory.ts
  - src/main/ai/agentSession/AgentSessionRuntimeService.ts
---

# Agent Prompt Layers

Agent conversations combine several independently stored prompt sources. They are not synchronized because each source has a different scope and lifecycle.

## Source contract

| Priority | Source | Storage | Scope and lifecycle |
|---:|---|---|---|
| 1 | Platform and runtime safety constraints | Application and runtime code | Non-overridable runtime policy; materialized with the connection |
| 2 | Agent System Prompt | `agent.instructions` in Agent configuration or the [bound coordinator role](#personal-assistant) | Authoritative role, goals, capability scope, and behavioral constraints; applies from the next fresh model turn after save |
| 3 | Workspace Instructions | `<workspace>/system.md` plus runtime-native `CLAUDE.md` / scoped `AGENTS.md` context | For open Agents other than [bound PA roots](#personal-assistant), an explicit `system.md` replaces the runtime's native base, including when the file is empty |
| 4 | Agent Persona | `<agent-data>/SOUL.md` | Persistent name, personality, tone, and communication style across workspaces |

Lower-priority guidance still applies when it does not conflict with a higher-priority source. `USER.md`, `memory/FACT.md`, journal entries, and retrieved knowledge are context rather than behavioral authority. This hierarchy is injected only when `agent.instructions` resolves to non-blank content. Agents without a configured System Prompt retain the legacy role-discovery and role-bearing `SOUL.md` fallback instead of receiving a hierarchy that points to a missing authority source.

The hierarchy is an explicit instruction contract provided to the model, not a deterministic enforcement or security boundary; application and runtime hooks independently enforce hard runtime and tool-safety constraints. Prompt composition still preserves existing workspace and `SOUL.md` content verbatim. This change does not structurally remove legacy role text, so resolving conflicts remains model-mediated rather than guaranteed.

Remote MCP skill instructions enter as origin-labeled tool results, not System
Prompt authority or local skill installations. Their tool approval and
integrity boundary is described in [MCP Skills Client](./mcp-skills-client.md).

## Personal Assistant

Pi Durable uses the fixed English instructions from the bundled Personal
Assistant definition for verified global and project roots and their prompt previews.
The role directs replies to follow the user's language. The Agent role alone
does not establish a coordinator binding.

Bound roots use Cherry Assistant's bundled skills and common tool capabilities.
They also load enabled skills and native project instructions such as `AGENTS.md`.
Their fixed role uses the native base and skips the workspace `system.md` override.
An Agent's own skill selections, MCP bindings and conversation history stay with that Agent.

A root's role and execution profile determine which coordination and schedule
tools Pi registers. A new event can add a reminder. It leaves the declared
tools and their order alone. Main checks the current input and authority
again when a tool runs.

Each real user input gets a short request reference in a separate reminder.
When several inputs share a model turn, the coordinator selects the intended
request for each work item and each public response. Selecting a card adds
its current assignment reference and revision to that reminder. When a
project is selected, Main also records that project's per-input reference
and original revision. The current instructions are available through
`list_work`. Editing them leaves the existing reminders and the fixed
role instructions intact. References carry no permission. If a submitted request reaches the end of a turn with
no public answer or work card, the host can request one correction. The
continuation names only the outstanding references and leaves the prefix
unchanged.

A project start and a progress report each add a pending reference. A
project at a decision point can use `list_work` to see the scoped titles and
statuses of earlier direct work. This lookup leaves the global transcript
in its own conversation. A final project report carries the outcome committed
by the current project owner, even if the start turn has already ended.

The original work receipt stays in native history. Its input ID locates the
receipt even when two messages have identical text. For each model request,
Main verifies the receipt and adds the same work reference used by `list_work` and its status
to a separate text block after the original input. The system prompt and tool
order stay unchanged. Reopening a conversation can reconstruct that placement
as long as the original input is still in context and authorized.

The reminder is local to the root request. Inherited child requests and
compaction retain the original text without the reminder or its private key.
The preview contains only the static prompt. These rules preserve comparable
request prefixes and do not guarantee a cache hit at the provider.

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
skips the file lookup for sealed Agents and bound PA roots. Each driver maps the common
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

The `agent-memory` MCP server owns memory tool instructions: updating durable
facts, appending events, and searching journal history. Each runtime connection
gets an in-process protocol instance bound to its Agent's storage. Disabling
Memory unmounts this server and its instructions; it does not disable the
SOUL.md, USER.md, or existing FACT.md snapshots. Pi exposes full MCP instructions
through native namespace discovery, so basic identity application rules remain
in the stable prompt independently of MCP discovery.

Before each new turn, the harness checks `SOUL.md`, `USER.md`, and `memory/FACT.md`
in Agent storage and delivers a complete `<agent_identity>` snapshot. This does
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
- `src/main/ai/agents/bootstrap.ts` owns first-run persona and user onboarding guidance.
- `src/main/ai/agentSession/AgentSessionRuntimeService.ts` owns next-turn connection reconciliation.
