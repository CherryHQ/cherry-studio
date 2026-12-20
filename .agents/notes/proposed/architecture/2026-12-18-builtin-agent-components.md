# Agent Note: Agent components in built-in plugins

Status: proposed

English | [中文](2026-12-18-builtin-agent-components.zh.md)

## Problem

Office ships through global skill synchronization. Every Cherry tools server registers scheduling independently of plugin activation. Neither feature has a plugin owner that users can disable.

## Proposal

Extend the [plugin boundaries](2026-12-02-plugin-module-boundaries.md) with trusted built-in declarations for bundled skills and session MCP contributions. Start with Office Transform and Schedules. The host owns component identity, access checks, activation and session lifetime. Only trusted code can bind a session factory. Keep the existing Cherry tools endpoint for cron so approvals and disabled tool names remain stable. Supply short guidance through MCP and keep detailed workflows in skills.

Reuse existing skill rows and per-agent choices across upgrades. Resolve effective availability from the owner and component preferences. Refresh session definitions on the next turn and reject stale scheduling calls after deactivation. Disabling access leaves stored jobs intact.

Browser control, Computer Use and Gen UI each retain their existing setting. The plugin catalog and settings pages read and write the same preference so upgrades preserve user choices. Browser and computer control share the automation server and declare separate skills and tool groups. Gen UI remains subject to session and channel restrictions.

For built-in plugins, this replaces the enablement rule in the [plugin lifecycle proposal](2026-12-16-plugin-ownership-and-lifecycle.md). SQLite stores plugin state in `plugin` and component choices in `plugin_component`. Browser, Computer Use and Gen UI retain the existing feature switches described above. Only installed packages have a `plugin_installation` record. The two unreleased plugin preference keys are removed.

Each MCP component has a logical server ID. `mcp_tool` stores settings by server ID and tool name. Browser and Computer Use each control the availability of `automation.js` and `automation.reset` independently. For each shared tool, both components edit the same approval choice owned by Browser. Disabling one component preserves the other component’s access and the shared choice. Main combines defaults with user settings and exposes them through DataApi. Session tools stay out of the external connection list.

## Alternatives considered

A separate scheduling endpoint would require migrating tool identities. Installing bundled code as an external archive would duplicate app resources and lose session context.

## Acceptance criteria

- AC1 — The catalog identifies the Office skill and the Schedules MCP contribution, including when disabled (verification: unit)
- AC2 — Office upgrades preserve skill identity and agent preferences across disable and re-enable (verification: database)
- AC3 — Enabled sessions expose cron under its existing identity with scheduling guidance. Disabled sessions omit both and stale calls fail (verification: MCP integration)
- AC4 — Reused sessions refresh after activation changes. Other Cherry tools and independently installed plugins retain their behavior (verification: runtime and plugin tests)
- AC5 — Toggling either automation surface from Plugins or Settings changes only that capability and skill. Disabled tool groups stay unavailable (verification: database and MCP tests)
- AC6 — Gen UI plugin state follows the existing switch and channel sessions still omit render_ui (verification: runtime tests)
- AC7 — Image Generation, Web Search, Knowledge Base and CLI Manager expose their tool names under one server per plugin. Each switch removes its own tools and guidance, rejects stale MCP calls and preserves knowledge scope, approvals and native model capabilities. (verification: MCP, runtime, Electron)
- AC8 — Notifications, Agent Collaboration and Agent Management can be disabled independently. Preserve recipient, interaction and role checks. Remove the global tool guide on upgrade without touching user-owned skills. Keep MCP task tracking, events and scheduled delivery independent. (verification: MCP, upgrade, Electron)
- AC9 — Office owns document conversion. Memory, Skill Manager, Skill Creator and MCP Manager have independent switches. Turning Memory off withdraws fact snapshots and memory operations while retaining persona, user profile and stored files. Disabling marketplace access leaves MCP skill discovery and existing installations intact. (verification: MCP, runtime, Electron)
- AC10 — Cherry Assistant, Cherry Doctor, Assistant Files and MCP Events have separate switches. Role, channel, workspace and report restrictions still apply. Disabled plugins reject stale calls. Disabling Doctor prevents new AI consultations but preserves system checks and undo. Disabling event management leaves subscriptions and background tasks intact. (verification: MCP, runtime, Electron)
- AC11 — Code Mate owns only available CLI preset skills with matching namespaces. Toggling it preserves CLI installations and Agent choices. Artifacts owns report_artifacts and rejects stale calls after deactivation. (verification: database, MCP, Electron)
- AC12 — Agent Management, Schedules, Web Search, Gen UI and Artifacts supply guidance through MCP InitializeResult.instructions. Host-rendered prompts reuse the same guidance once, respecting tool visibility, channel limits and editable overrides. No new manifest field is required. (verification: MCP, prompt, runtime)
- AC13 — Feedback owns draft preparation and the feedback workflows independently of Doctor. No role or skill requires tools from a disabled plugin. Doctor supplies its private diagnostic workflow through MCP and Pi without enabling filesystem access. (verification: role, MCP, Electron)
- AC14 — Onboarding owns the complete and reset actions on config. Agent Management owns the remaining actions. Each switch independently filters the schema, instructions and stale calls. Onboarding preserves existing completion state, names and interactive restrictions. (verification: MCP, prompt)
- AC15 — Memory provides one shared set of instructions, preserving editable overrides and host identity snapshots. Browser and Computer Use both declare js and reset on the shared server. (verification: runtime, MCP, Electron)
- AC16 — Web Search and Knowledge Base contribute one citation section for the current turn's citable tools. Preserve aliases, user overrides and the date for native search. Exclude client overrides of built-in tools. (verification: MCP, prompt, AI SDK)
- AC17 — Each built-in declares its skills, tools and adapters. The host registers shared config and automation providers once, preserving tool identities, request authorization and resource paths. (verification: catalog, MCP, AI SDK)
- AC18 — Plugin details independently disable bundled skills, MCP components and tools while retaining child preferences. External plugins keep installed server settings. (verification: PluginsSettings, Electron)
- AC19 — Subsequent turns omit disabled tools and their guidance. Existing connections refuse disabled calls. Shared config and automation retain the other plugin’s authorized scope. (verification: cherryBuiltinTools, cherryAutonomyTools, automationRepl)
- AC20 — Users can switch tool auto-approval in either direction while data scope and unattended authorization still apply. (verification: builtinToolPolicy, registerBuiltinTools)
- AC21 — SQLite persists built-in plugin and component choices. Overrides survive preset updates and reset restores inheritance. (verification: BuiltinPluginService)
- AC22 — Built-in and external MCP share a tool access API. Existing external settings survive and built-in tools mount once. (verification: McpServerService, PluginsSettings)

## Risks

An orphaned component can bypass a preference. A cached connection can retain old instructions. Test both upgrade and warm-session paths. Reserve built-in identities and report collisions without taking ownership of user content.
