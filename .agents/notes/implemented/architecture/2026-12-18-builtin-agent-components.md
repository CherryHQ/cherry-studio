# Agent Note: Agent components in built-in plugins

Status: implemented

English | [中文](2026-12-18-builtin-agent-components.zh.md)

## Problem

Office ships through global skill synchronization. Every Cherry tools server registers scheduling independently of plugin activation. Neither feature has a plugin owner that users can disable.

## Decision

The host extends the [plugin boundaries](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md) with trusted built-in declarations for bundled skills and session MCP contributions. Built-in plugins are consolidated by business domain under `src/main/services/plugins/builtin/` (12 agent plugins: `workspace`, `knowledge`, `schedules`, `extensions`, `files`, `app`, `web-search`, `image-generation`, `gen-ui`, `browser`, `computer-use`, and `code-mate`, plus 2 server plugins: `github` and `vcs` — 14 built-in plugins total). Each domain owns its own session MCP server (`workspace`, `knowledge`, `schedules`, `extensions`, `files`, `app`, `web-search`, `image-generation`, `gen-ui`, with `browser` and `computer-use` keeping the shared `automation` server). Legacy server aliases (`cherry-tools`, `agent-memory`, `skills`, `mcp-manager`, `assistant`, `assistant-files`, `doctor`) remain accepted for persisted `agent.disabled_tools`, historical message cards, citations, and Gen UI parsing without requiring a database migration. Plugins with mixed bundled skills declare `runtimeOnlySkills` (such as `cherry-cli-manager` on `builtin.extensions`) and `standaloneSkills` (such as `skill-creator` on `builtin.extensions` and `office-transform` on `builtin.files`). The host owns component identity, access checks, activation and session lifetime. Only trusted code can bind a session factory. MCP supplies short guidance. Skills carry detailed workflows.

Upgrades reuse skill rows and per-agent choices. Owner and component preferences determine availability. Sessions refresh definitions on the next turn and reject stale scheduling calls after deactivation. Disabling access leaves stored jobs intact.

Browser control, Computer Use and Gen UI each retain their existing setting. The plugin catalog and settings pages read and write the same preference so upgrades preserve user choices. Browser and computer control share the automation server and declare separate skills and tool groups. Gen UI remains subject to session and channel restrictions.

For built-in plugins, this replaces the enablement rule in the [plugin lifecycle proposal](../../implemented/architecture/2026-12-16-plugin-ownership-and-lifecycle.md). SQLite stores plugin state in `plugin` and component choices in `plugin_component`. Browser, Computer Use and Gen UI retain the existing feature switches described above. Only installed packages have a `plugin_installation` record. The two unreleased plugin preference keys are removed.

Each MCP component has a logical server ID. `mcp_tool` stores settings by server ID and tool name. Browser and Computer Use each control the availability of `automation.js` and `automation.reset` independently. For each shared tool, both components edit the same approval choice owned by Browser. Disabling one component preserves the other component’s access and the shared choice. Main combines defaults with user settings and exposes them through DataApi. Session tools stay out of the external connection list. Titles, descriptions and input schemas come from tool discovery.

Main resolves the tool by its original server identity. Claude Code, Pi Durable and Chat use the [same MCP decision](../../../../docs/dev/references/ai/tool-approval.md#module-boundaries) for a given set of access facts. The SDK tool list describes availability. Main checks current permissions again before handing off a call. A Chat reply applies once to the matching request, tool, call ID and input. Local browser leases retain their own scope and read-only checks.

Each plugin declares an ordered list of MCP components with stable keys. Each tool retains its contributors’ component keys. Claude and Pi apply shared Agent restrictions to tool aliases and server wildcards. Mounting, guidance, Claude’s SDK allowlist and connection reuse share one resolution of the session’s available tools. Only script callers without visible schemas receive public configuration signatures. Skills describe workflows. Tool descriptions explain inputs. MCP instructions cover behavior for available tools and omit generated tool lists. Claude and Pi reuse connections when a change affects only approval or unmounted components. They recheck approval on each call and rebuild when exposed tools or instructions change. Claude, Pi and Chat adapt one source-independent MCP decision. Plan requires trusted read-only capability. Disabled tools and modified arguments invalidate pending grants. Lint limits access to raw settings and shared cases exercise each adapter.

## Alternatives considered

A separate scheduling endpoint would require migrating tool identities. Installing bundled code as an external archive would duplicate app resources and lose session context.

## Consequences

The catalog and runtimes share component declarations. The host loads trusted factories separately and registers shared tools once. Deactivation withdraws tools and guidance while preserving jobs, skill choices and user files. Native search retains its date context.

## Verification

- AC1 — `PluginManagerService` — The catalog identifies the Office skill and the Schedules MCP contribution, including when disabled
- AC2 — `SkillService` — Office upgrades preserve skill identity and agent preferences across disable and re-enable
- AC3 — `cherryBuiltinTools` — Enabled sessions expose cron under its existing identity with scheduling guidance. Disabled sessions omit both and stale calls fail
- AC4 — `agentSessionWarmup, piConnectionSignature` — Reused sessions refresh after activation changes. Other Cherry tools and independently installed plugins retain their behavior
- AC5 — `automationRepl, automationSkills` — Toggling either automation surface from Plugins or Settings changes only that capability and skill. Disabled tool groups stay unavailable
- AC6 — `GenUiTool, settingsBuilder` — Gen UI plugin state follows the existing switch and channel sessions still omit render_ui
- AC7 — `cherryBuiltinTools, buildAgentParams` — Image Generation, Web Search, Knowledge Base and CLI Manager expose their tool names under one server per plugin. Each switch removes its own tools and guidance, rejects stale MCP calls and preserves knowledge scope, approvals and native model capabilities.
- AC8 — `cherryAutonomyTools, builtinSkills` — Notifications, Agent Collaboration and Agent Management can be disabled independently. Preserve recipient, interaction and role checks. Remove the global tool guide on upgrade without touching user-owned skills. Keep MCP task tracking, events and scheduled delivery independent.
- AC9 — `agentMemory, skills, mcpManager` — Office owns document conversion. Memory, Skill Manager, Skill Creator and MCP Manager have independent switches. Turning Memory off withdraws fact snapshots and memory operations while retaining persona, user profile and stored files. Disabling marketplace access leaves MCP skill discovery and existing installations intact.
- AC10 — `assistant, AssistantFileToolsServer, cherryMcpEventTools, DoctorAgentService` — Cherry Assistant, Cherry Doctor, Assistant Files and MCP Events have separate switches. Role, channel, workspace and report restrictions still apply. Disabled plugins reject stale calls. Disabling Doctor prevents new AI consultations but preserves system checks and undo. Disabling event management leaves subscriptions and background tasks intact.
- AC11 — `CodeCliService, cherryBuiltinTools` — Code Mate owns only available CLI preset skills with matching namespaces. Toggling it preserves CLI installations and Agent choices. Artifacts owns report_artifacts and rejects stale calls after deactivation.
- AC12 — `buildAgentPrompt, buildSystemPrompt` — Agent Management, Schedules, Web Search, Gen UI and Artifacts supply guidance through MCP InitializeResult.instructions. Host-rendered prompts reuse the same guidance once, respecting tool visibility, channel limits and editable overrides. No new manifest field is required.
- AC13 — `assistant, doctorTools, BuiltinAgentProvisioner` — Feedback owns draft preparation and the feedback workflows independently of Doctor. No role or skill requires tools from a disabled plugin. Doctor supplies its private diagnostic workflow through MCP and Pi without enabling filesystem access.
- AC14 — `cherryAutonomyTools, buildAgentPrompt` — Onboarding owns the complete and reset actions on config. Agent Management owns the remaining actions. Each switch independently filters the schema, instructions and stale calls. Onboarding preserves existing completion state, names and interactive restrictions.
- AC15 — `identity.sdkContract, automationRepl` — Memory provides one shared set of instructions, preserving editable overrides and host identity snapshots. Browser and Computer Use both declare js and reset on the shared server.
- AC16 — `assembleSystemPrompt, citationInstructions, buildAgentParams` — Web Search and Knowledge Base contribute one citation section for the current turn's citable tools. Preserve aliases, user overrides and the date for native search. Exclude client overrides of built-in tools. The synthesis file-back proposal takes over and extends this citation-section contribution: [knowledge synthesis file-back](../../proposed/feature/2026-12-31-knowledge-synthesis-file-back.md).
- AC17 — `registerBuiltinTools, cherryAutonomyTools` — Each built-in declares its skills, tools and adapters. The host registers shared config and automation providers once, preserving tool identities, request authorization and resource paths.
- AC18 — `PluginsSettings, Electron` — Plugin details independently disable bundled skills, MCP components and tools while retaining child preferences. External plugins keep installed server settings.
- AC19 — `cherryBuiltinTools, cherryAutonomyTools, automationRepl` — Subsequent turns omit disabled tools and their guidance. Existing connections refuse disabled calls. Shared config and automation retain the other plugin’s authorized scope.
- AC20 — `McpAccessService, registerBuiltinTools` — Users can switch tool auto-approval in either direction while data scope and unattended authorization still apply.
- AC21 — `BuiltinPluginService` — SQLite persists built-in plugin and component choices. Overrides survive preset updates and reset restores inheritance.
- AC22 — `McpServerService, PluginsSettings` — Built-in and external MCP share a tool access API. Existing external settings survive and built-in tools mount once.
