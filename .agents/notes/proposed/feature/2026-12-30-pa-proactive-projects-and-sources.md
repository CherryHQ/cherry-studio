# Agent Note: Personal Assistant Proactive Projects, Delta-Dedup Monitoring, and Shared Knowledge Sources

Status: proposed

English | [中文](2026-12-30-pa-proactive-projects-and-sources.zh.md)

## Problem

Personal Assistant (PA) already coordinates delegated work, project coordinators, scheduled plans, and external MCP events, but five gaps limit proactive day-to-day usability:

1. Users cannot inspect, enable, create, pause, resume, archive, or resolve rule proposals for PA projects conversationally inside chat without opening settings dialogs.
2. The unified PA right-hand sidebar shows work cards and plans globally without a lightweight project filter, making multi-project triage noisy.
3. Enabling an existing local workspace as a PA project gives the coordinator no immediate, bounded overview of the repository's Git state, tech stack, README, agent instructions, or open TODOs.
4. Shared PA settings expose MCP servers, skills, disabled tools, permission mode, and quiet hours, but cannot authorize a scoped subset of Knowledge Bases shared across Global PA and Project Coordinators.
5. Conditional Ambient Scout schedules (`delivery: "conditional"`, `execution: "coordinate"`) lack a compaction-proof baseline of previously delivered reports (`priorDeliveries` / `lastNotifiedAt`) in their scheduled turn prompt and lack concise system-prompt guidance for offering conditional watches at natural conversation boundaries without creating unrequested background jobs.

## Proposal

Layer five focused capabilities onto the existing Personal Assistant architecture without adding parallel databases, dead HTTP endpoints, or persistent chat-canvas banners:

1. **Conversational `project` coordinator tool**: Register `mcp__workspace__project` in `coordinatorTools.ts` (exposed to Pi Durable coordinator roots and auto-approved on root coordinator turns). `list` returns enabled projects and un-enabled user workspaces for Global PA (or scopes to the owning project without `availableWorkspaces` for Project Coordinators). Mutating actions (`enable`, `create_managed`, `update`, `pause`, `resume`, `archive`, `resolve_proposal`) require an interactive user turn on Global PA and return `DispatchInputCorrection` otherwise; `enable` also runs deterministic Project Onboarding Recon and returns `{ project, recon }`.
2. **Right-pane project filter**: Add a project scope filter to the unified PA right sidebar so users can narrow work cards, plans, and project controls to one project or view all scopes.
3. **Internal deterministic Project Onboarding Recon**: Implement bounded Tier-0 read-only inspection in `projectOnboardingRecon.ts` (`inspectProjectOnboarding` / `inspectDirectoryOnboarding`), consumed directly by `project(action="enable")`. Inspect Git branch, dirty file count, and up to 5 recent commits via `execFile('git', ...)` with strict timeouts (`1500` ms) and buffer caps (`256` KB), plus top-level bounded file reads (at most `8` KB per file, `32` KB total) for `AGENTS.md`/`CLAUDE.md`, stack markers (`package.json`, `tsconfig.json`, `pyproject.toml`, `requirements.txt`, `Cargo.toml`, `go.mod`), `README.md` summary (`<= 240` chars), and up to 5 unchecked `TODO.md` items. Missing paths and non-Git folders degrade cleanly.
4. **Shared Knowledge Base authorization & inheritance**: Extend `PaSettings` (`GET/PATCH /pa/settings`) with `knowledgeBaseIds` backed by Global PA's `agent_knowledge_base` rows, validating every ID against `knowledge_base` inside `withWriteTx`. Propagate `knowledgeBaseIds` through `resolveSessionAgentSettings` to both Global PA and Project Coordinators, and update `agentMcpServers.ts` `getKnowledgeAccess` to resolve effective settings so an explicit `knowledgeBaseIds` list scopes `kb_*` tools instead of bypassing via `allKnowledgeBases: true`.
5. **Conditional Ambient Scout delta-dedup baseline & boundary guidance**:
   - In `paScheduleAdmission.ts`, add `readPriorConditionalDeliveriesTx` to read up to 3 most recent completed runs for the same plan that were actually delivered (`report === 'relayed'` or `localPublicationId !== null`) or queued for Morning Brief (`reasonCode === 'quiet-hours-buffered'`), defanging `<system-reminder>` tags and capping each summary at `400` characters. Inject `lastNotifiedAt` and `priorDeliveries` into `scheduledInstruction` for non-initialization `delivery === 'conditional'` turns (leaving `always`, `silent`, initialization, and first-run prompts unchanged).
   - Extend `resources/builtin-agents/personal-assistant/agent.json` instructions with concise guidance for `project` onboarding summaries, offering conditional watches naturally at conversation boundaries without creating unrequested background schedules, and reporting only genuinely new deltas beyond `priorDeliveries` while staying silent (`no_change`) otherwise.

## Alternatives considered

- **LLM-driven onboarding exploration on project enable**: Rejected because spawning an exploratory model turn adds latency, token cost, and non-deterministic failures; a bounded Tier-0 read-only probe returns structured facts in milliseconds for the coordinator to summarize.
- **Standalone `/pa/projects/:workspaceId/recon` and `/pa/catch-up` HTTP routes with persistent chat-canvas banners**: Rejected because persistent banners clutter the PA conversation canvas, duplicate right-pane triage/list views, and leave unconsumed routes once removed; keeping `inspectProjectOnboarding` internal to `project(enable)` preserves natural boundary-time proactivity with zero dead API surface.
- **Replacing `allKnowledgeBases` on `BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT` in `builtinAgentCapabilities.ts`**: Rejected because it would break default open access when the user has not restricted Knowledge Bases (`knowledgeBaseIds: []`) and conflict with existing built-in capability parity with Cherry Assistant. Scoping dynamically in `getKnowledgeAccess` preserves empty-list defaults while enforcing explicit authorization lists.
- **Separate deduplication table for Ambient Scout runs**: Rejected because `agent_task_run` already records settled `requestedDelivery` / `summary`, `localPublicationId`, `report`, and `reasonCode === 'quiet-hours-buffered'`; querying recent delivered/buffered runs directly avoids parallel state.

## Acceptance criteria

- AC1 — Global PA interactive turns can list, enable (returning `{ project, recon }`), create managed, update, pause, resume, archive, and resolve proposals via the `project` coordinator tool, while Project Coordinators only receive their own project from `list` and cannot execute project mutations (verification: unit)
- AC2 — The PA right-hand sidebar provides a project scope filter that narrows displayed work cards and project context without altering the single PA conversation entry (verification: renderer)
- AC3 — `inspectProjectOnboarding` and `inspectDirectoryOnboarding` return deterministic bounded Tier-0 Git, stack, agent-instruction, README summary, and open TODO facts for `project(enable)`, degrading cleanly for non-Git directories and missing paths (verification: unit)
- AC4 — `PATCH /pa/settings` validates and persists `knowledgeBaseIds` on Global PA, `resolveSessionAgentSettings` propagates them to Project Coordinators, and `agentMcpServers` enforces explicit `knowledgeBaseIds` scoping while preserving `allKnowledgeBases` when empty (verification: unit, renderer)
- AC5 — `readPriorConditionalDeliveriesTx` and `startManagedScheduleTurn` inject up to 3 recent delivered or quiet-hours-buffered run summaries (`lastNotifiedAt` + `priorDeliveries`, defanged and bounded) into `delivery === 'conditional'` scheduled turns while omitting them on `always`, initialization, and first runs, and `resources/builtin-agents/personal-assistant/agent.json` guides boundary watch offers and delta-only reporting (verification: unit)

## Risks

- Project Onboarding Recon reads only top-level marker files up to `8` KB each (`32` KB total); nested monorepo sub-packages or large `README.md` preambles may yield partial stack or summary metadata, which the coordinator can still refine on demand.
- Restricting `allKnowledgeBases` in `getKnowledgeAccess` whenever `baseIds.length > 0` also applies to explicit per-turn `selectedKnowledgeBaseIds`, which matches the narrowing contract in `resolveKnowledgeBaseScope`.
- Injecting up to 3 truncated (`400`-char) `priorDeliveries` summaries protects against compaction loss and repeated notifications across runs, while semantic deduplication quality still depends on the configured LLM following the `priorDeliveries` instruction.
