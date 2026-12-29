# Agent Note: Unified renderer contribution kernel, package boundaries, and fork target orchestration

Status: implemented

English | [中文](2026-12-16-renderer-contribution-architecture.zh.md)

## Problem

Session, topic and message actions used component closures that plugins could neither describe nor invoke across process boundaries. Fork inherited its source environment. Adding a separate action per provider would duplicate eligibility checks and leave external resources outside crash recovery.

## Decision

The [command services](../../../../src/renderer/services/command/) own command dispatch, menu projections and key subscriptions. The protocol carries serializable targets. A view registers handlers for its lifetime and supplies a row overlay when the menu opens. The host resolves commands against the live view again at execution time. Native and Cherry menus share visibility, enablement, disabled reasons and checked state.

The [window registry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) derives commands, menus, shortcuts and view slots from the same activation records and publishes them together after validation. The SDK uses extension points for data sources and slots for views. Execution profiles, quotas, activation, disposal and outbound permissions stay in the plugin layer. Replacement hooks are limited to allowlisted commands and cannot take over a transaction.

The workspace catalog shares capability queries within a window and refreshes on main-process broadcasts. Both Fork entry points use that catalog. The [host](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) journals provisioning, publishes environment and session data in one write transaction, and compensates failed work. Recovery retains outstanding cleanup until the owning provider can run.

## Alternatives considered

- **Keep a closed `ContributionKind` union (`'slot' | 'panel' | 'previewer' | 'status-item'`) in core SDK and bridge routing**: rejected because the kernel runs identical storage/quota/disposal code for those shapes, turning business UI placement into a monolithic core switch that breaks Open/Closed and fails the Second-Plugin Test.
- **Let VCS/isolation plugins register `Fork in Worktree` menu actions or run `session.fork.before` hooks**: rejected because plugins lack access to host fork eligibility/checkpoint state, duplicate entries per isolation provider, fail Native OS menu parity cleanly, and escape WAL + atomic `withWriteTx` + joint rollback.
- **Keep `ActionRegistry` bolted onto `CommandContextMenu` via `extraItems`**: rejected because 30-callback closure contexts cannot receive declarative plugin or `onCommand` contributions safely across render/window/sandbox boundaries.
- **Hardcode Git worktrees in host `fork`/`create` flows (Orca model) rather than VCS-agnostic `AgentWorkspaceProvisioner`**: rejected because it couples core host schemas and transactions to Git instead of supporting arbitrary workspace environments (`jj`, CoW clones, containers).
- **Retain whole-`Map` React Context broadcasting in [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx)**: rejected because connecting list-level `session.*` and plugin context keys would re-introduce list subscription re-render storms.

## Consequences

Menu contributions must be released with their view or plugin. Providers own rollback of external resources. The host records and retries cleanup.

## Verification

- AC1 — `dependencies.test.ts + plugin-isolation-boundary.test.ts`: Package and lint tests reject concrete plugin dependencies in the kernel.
- AC2 — `contributions.test.ts`: Unrelated keys do not notify subscribers and row overlays stay local.
- AC3 — `contributions.test.ts + nativePopupMenu.test.ts`: Menu state, submenu collapse and command dispatch survive projection.
- AC4 — `pluginActivation.test.ts`: Validated declarations activate lazily and unload releases contributions.
- AC5 — `pluginActivation.test.ts`: Host calls require authorization and transactional commands reject replacement.
- AC6 — `Sessions.test.tsx + Topics.test.tsx + messageMenuBarActions.test.tsx`: Session, topic and footer actions dispatch against their intended targets.
- AC7 — `workspaceEnvironmentCatalog.test.ts + Electron`: Two windows with 20 subscribers each issued one request pair per window, then refreshed on each broadcast.
- AC8 — `ForkSessionDialog.test.tsx + Electron`: A fixture catalog offered five choices. Selecting an environment and cancelling returned no fork.
- AC9 — `fork/__tests__/publication.test.ts`: Database tests cover atomic publication, rollback and journal recovery.
- AC10 — `pnpm docs:check`: Link and pairing checks cover the bilingual note and sibling references.
