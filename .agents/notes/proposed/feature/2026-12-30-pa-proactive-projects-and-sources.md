# Agent Note: Personal Assistant Proactive Projects, Catch-Up Digest, and Shared Knowledge Sources

Status: proposed

English | [中文](2026-12-30-pa-proactive-projects-and-sources.zh.md)

## Problem

Personal Assistant (PA) already coordinates delegated work, project coordinators, scheduled plans, and external MCP events, but six gaps limit proactive day-to-day usability:

1. Users cannot inspect, enable, create, pause, resume, archive, or resolve rule proposals for PA projects conversationally inside chat without opening settings dialogs.
2. The unified PA right-hand sidebar shows work cards and plans globally without a lightweight project filter, making multi-project triage noisy.
3. Enabling an existing local workspace as a PA project gives the coordinator no immediate, bounded overview of the repository's Git state, tech stack, README, agent instructions, or open TODOs.
4. Returning to PA after an absence requires manually checking work cards and repositories to spot unmerged worktrees, stalled or blocked runs, and external Git commits.
5. Shared PA settings expose MCP servers, skills, disabled tools, permission mode, and quiet hours, but cannot authorize a scoped subset of Knowledge Bases shared across Global PA and Project Coordinators.
6. PA lacks concise system-prompt guidance for configuring conditional Ambient Scout schedules (`delivery: "conditional"`, `execution: "coordinate"`) that cross-check authorized knowledge bases, web search, conversation history, memory, and connected MCP tools while staying silent on `no_change`.

## Proposal

Layer six focused capabilities onto the existing Personal Assistant architecture without adding parallel databases or breaking existing coordinator invariants:

1. **Conversational `project` coordinator tool**: Register `mcp__workspace__project` in `coordinatorTools.ts` (exposed to Pi Durable coordinator roots and auto-approved on root coordinator turns). `list` returns enabled projects and un-enabled user workspaces for Global PA (or scopes to the owning project without `availableWorkspaces` for Project Coordinators). Mutating actions (`enable`, `create_managed`, `update`, `pause`, `resume`, `archive`, `resolve_proposal`) require an interactive user turn on Global PA and return `DispatchInputCorrection` otherwise; `enable` also runs deterministic Project Onboarding Recon and returns `{ project, recon }`.
2. **Right-pane project filter**: Add a project scope filter to the unified PA right sidebar so users can narrow work cards, plans, and project controls to one project or view all scopes.
3. **Deterministic Project Onboarding Recon**: Implement bounded Tier-0 read-only inspection in `projectOnboardingRecon.ts` and expose `GET /pa/projects/:workspaceId/recon`. Inspect Git branch, dirty file count, and up to 5 recent commits via `execFile('git', ...)` with strict timeouts (`1500` ms) and buffer caps (`256` KB), plus top-level bounded file reads (at most `8` KB per file, `32` KB total) for `AGENTS.md`/`CLAUDE.md`, stack markers (`package.json`, `tsconfig.json`, `pyproject.toml`, `requirements.txt`, `Cargo.toml`, `go.mod`), `README.md` summary (`<= 240` chars), and up to 5 unchecked `TODO.md` items. Missing paths and non-Git folders degrade cleanly.
4. **Return Digest / Catch-Up**: Implement deterministic aggregation in `paCatchUpDigest.ts` and expose `GET /pa/catch-up?since=<ms>`. Collect unmerged worktrees (`releasedAt === null` on completed, blocked, or needs-review works), stalled or awaiting-user works, and external Git updates (dirty files or recent commits since `since`) across up to 8 active projects (`1000` ms per-command timeout). Return `totalItems: 0` when nothing needs attention; keep the PA conversation canvas free of persistent floating banners while downstream presentation is aligned.
5. **Shared Knowledge Base authorization & inheritance**: Extend `PaSettings` (`GET/PATCH /pa/settings`) with `knowledgeBaseIds` backed by Global PA's `agent_knowledge_base` rows, validating every ID against `knowledge_base` inside `withWriteTx`. Propagate `knowledgeBaseIds` through `resolveSessionAgentSettings` to both Global PA and Project Coordinators, and update `agentMcpServers.ts` `getKnowledgeAccess` to resolve effective settings so an explicit `knowledgeBaseIds` list scopes `kb_*` tools instead of bypassing via `allKnowledgeBases: true`.
6. **Ambient Scout conditional cron guidance**: Extend `resources/builtin-agents/personal-assistant/agent.json` instructions with concise guidance for the `project` tool (summarizing `recon` after enabling a project) and for creating conditional Ambient Scout plans (`mcp__schedules__cron` with `delivery: "conditional"` and `execution: "coordinate"`) that cross-check authorized Knowledge Bases, Web Search, conversation history, `USER.md`/`MEMORY.md`, and connected MCP tools, staying silent (`no_change`) when no genuinely new user-relevant delta exists.

## Alternatives considered

- **LLM-driven onboarding exploration on project enable**: Rejected because spawning an exploratory model turn adds latency, token cost, and non-deterministic failures; a bounded Tier-0 read-only probe returns structured facts in milliseconds for the coordinator to summarize.
- **Replacing `allKnowledgeBases` on `BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT` in `builtinAgentCapabilities.ts`**: Rejected because it would break default open access when the user has not restricted Knowledge Bases (`knowledgeBaseIds: []`) and conflict with existing built-in capability parity with Cherry Assistant. Scoping dynamically in `getKnowledgeAccess` preserves empty-list defaults while enforcing explicit authorization lists.
- **Dedicated catch-up database table or background poller**: Rejected because `assistantPublicationService.works()` and bounded on-demand Git checks across at most 8 active projects already provide fresh, deterministic state without extra persistence or idle polling cost.

## Acceptance criteria

- AC1 — Global PA interactive turns can list, enable (returning `{ project, recon }`), create managed, update, pause, resume, archive, and resolve proposals via the `project` coordinator tool, while Project Coordinators only receive their own project from `list` and cannot execute project mutations (verification: unit)
- AC2 — The PA right-hand sidebar provides a project scope filter that narrows displayed work cards and project context without altering the single PA conversation entry (verification: renderer)
- AC3 — `GET /pa/projects/:workspaceId/recon` and `inspectProjectOnboarding` return deterministic bounded Tier-0 Git, stack, agent-instruction, README summary, and open TODO facts, degrading cleanly for non-Git directories and missing paths (verification: unit)
- AC4 — `GET /pa/catch-up` and `buildPaCatchUpDigest` deterministically aggregate unmerged worktrees, stalled or awaiting-input works, and active-project Git updates, returning `totalItems: 0` when nothing needs attention (verification: unit)
- AC5 — `PATCH /pa/settings` validates and persists `knowledgeBaseIds` on Global PA, `resolveSessionAgentSettings` propagates them to Project Coordinators, and `agentMcpServers` enforces explicit `knowledgeBaseIds` scoping while preserving `allKnowledgeBases` when empty (verification: unit, renderer)
- AC6 — `resources/builtin-agents/personal-assistant/agent.json` instructs PA to summarize `project` onboarding recon and to create `delivery: "conditional"`, `execution: "coordinate"` Ambient Scout schedules that cross-check authorized sources and remain silent on `no_change` (verification: unit)

## Risks

- Running `git status` and `git log` across up to 8 active projects during `GET /pa/catch-up` could add latency on slow network filesystems; per-command `1000` ms timeouts and `Promise.all` execution bound worst-case wall time.
- Project Onboarding Recon reads only top-level marker files up to `8` KB each (`32` KB total); nested monorepo sub-packages or large `README.md` preambles may yield partial stack or summary metadata, which the coordinator can still refine on demand.
- Restricting `allKnowledgeBases` in `getKnowledgeAccess` whenever `baseIds.length > 0` also applies to explicit per-turn `selectedKnowledgeBaseIds`, which matches the narrowing contract in `resolveKnowledgeBaseScope`.
