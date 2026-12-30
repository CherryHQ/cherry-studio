# Agent Note: Personal Assistant SOTA L2 Orchestration and Policy Controls

Status: proposed

English | [中文](2026-12-28-pa-sota-l2-orchestration.zh.md)

## Problem

An audit of the Personal Assistant (PA) stack against production agent-orchestration failure modes identified seven concrete gaps that remain after the L1 stabilization pass:

1. `GET /pa/conversation` unconditionally serializes every historical user input and declaration, while `CoordinatorConversation` couples the right-hand work triage sidebar to that single payload; after native compaction or `/clear` context rotation, open `assistant_work` IDs can fall outside the coordinator's active prompt window.
2. Headless PA workers can loop through repeated denied or unavailable tool-approval calls inside a single turn without a circuit breaker, and the coordinator instructions lack an explicit neutral-conflict rule.
3. `list_work` does not surface whether an active project actually has saved instructions or prioritize active projects, and new users with existing workspaces have no lightweight, skippable project onboarding path on the PA welcome screen.
4. When multiple sibling workers are dispatched from the same `(ownerSessionId, sourceId, parentDeliveryId)`, the first completed worker receipt immediately triggers a coordinator LLM turn while unblocked siblings are still running, and already-covered sibling `accepted` receipts can still trigger redundant follow-up turns.
5. Although `threadInput.steer` already exists across Pi Durable, Claude SDK, Codex, and ACP drivers, headless gating in local drivers and `AgentSessionRuntimeService` blocks PA from steering running workers mid-flight (`steer_work`), and running work cards lack a 5-minute runtime inactivity (`stalled`) indicator.
6. The coordinator receives no prompt-time or `list_work` visibility when an ordinary foreground session or another worker already has a live turn active in the same workspace path.
7. `assistant_project` only overrides instructions and lifecycle state; project coordinators and project-scoped workers cannot override shared PA permission/tool policy per project.

## Proposal

Layer L2 orchestration improvements cleanly above the L1 PA architecture without duplicating existing capabilities (`GET /pa/works`, 1-hop `dispatch_work({ workspace_id })`, `/clear` context rotation, and driver `threadInput.steer`):

1. **Paginated conversation & independent work triage**: Add optional `limit`/`before` cursor pagination (`hasMore`, `nextBefore`) to `GET /pa/conversation`, query `/pa/works` independently in `CoordinatorConversation`, and freeze `<active_work />` facts into `$.paReminder` when an interactive coordinator input starts after context rotation or compaction.
2. **Worker approval storm circuit breaker & neutral conflict guardrail**: Enforce a per-`(sessionId, turnRef)` limit (`3`) on denied/unavailable approval gates for headless PA workers in `piToolGate` / `piCoordinatorApproval`, and add neutral conflict-reporting, `steer_work`, and 1-hop dispatch guidance to `personal-assistant/agent.json`.
3. **Project discovery & skippable onboarding**: Enrich `list_work().workspaces` with `has_instructions` and active-project-first ordering, and show a skippable multi-select project activation card on the empty PA welcome screen when user workspaces exist and no projects are enabled.
4. **Interactive fan-in coalescing barrier**: Hold `outcome === 'success'` worker receipts up to `15_000` ms while unblocked sibling workers from the same `(ownerSessionId, sourceId, parentDeliveryId)` are actively running (never delaying failures or `needs_attention` alerts), emit `<sibling_result />` facts for co-ready siblings, and auto-settle `accepted` sibling receipts on coordinator turn completion only when their work is already delivered.
5. **Multi-harness `steer_work` & 5-minute stall signal**: Enable `threadInput.steer` on headless turns for runtimes whose underlying session supports headless steering (`Pi Durable`, `Claude SDK`, `ACP`, `Cursor`), keep headless `Codex` returning `unsupported` (since `packages/agent-runtime-codex` rejects headless steer) so PA falls back cleanly to `dispatch_work` or `cancel_work`, expose `AgentSessionRuntimeService.steerDelivery` + `mcp__workspace__steer_work`, and track per-turn runtime activity to flag `stalled: true` after 5 minutes without activity when no approval/question is pending.
6. **Same-path concurrent activity reminders**: Query active live ordinary/worker turns per workspace from `AgentSessionRuntimeService`, expose `active_turns` in `list_work().workspaces`, and freeze `<active_workspace />` facts into `$.paReminder` without breaking KV-cache prefix stability.
7. **Per-project policy override**: Add nullable JSON column `policy_override` on `assistant_project` (`0068_pa_project_policy.sql`), overlay it onto global PA settings in `paSettings`, propagate project `permissionMode` overrides to coordinated worker deliveries when supported by the worker runtime, and expose a project permission-mode override selector in `WorkspaceProjectSettings`.

## Alternatives considered

- **Hard workspace write leases or automatic Git worktrees**: Rejected because automatic worktrees break toolchains lacking installed `node_modules`/caches and write leases falsely block concurrent read-only queries; `<active_workspace />` reminders inform the model to coordinate or opt into `new_worktree: true` only when mutating files.
- **Co-claiming multiple receipt rows onto one `deliveryTurnRef`**: Rejected because `verifyReceiptTx` enforces a strict 1:1 `delivering` receipt-to-turn invariant; emitting `<sibling_result />` facts and auto-settling only verified-delivered sibling receipts preserves fail-safe delivery if the model omits a sibling from `covered_delivery_ids`.
- **Mandatory project selection modal before using PA**: Rejected because general non-project chat must remain zero-friction; the onboarding card appears only on the empty welcome state and is dismissible.

## Acceptance criteria

- AC1 — `GET /pa/conversation` supports backward-compatible `limit` and `before` pagination returning `hasMore` and `nextBefore`, while `CoordinatorConversation` reads work triage from `/pa/works` and post-rotation/compaction requests include `<active_work />` reminders when open public work exists (verification: unit, renderer)
- AC2 — Headless PA worker turns short-circuit further approval-gated tool calls after 3 denied or unavailable approvals in the same turn and report the blocked state instead of looping (verification: unit)
- AC3 — `list_work().workspaces` sorts active projects first with `has_instructions`, and the empty PA welcome screen offers a skippable workspace-to-project onboarding card when user workspaces exist without active PA projects (verification: unit, renderer)
- AC4 — Successful sibling worker receipts from the same `(ownerSessionId, sourceId, parentDeliveryId)` wait up to 15 seconds while unblocked siblings run, emit `<sibling_result />` facts when co-ready, auto-settle delivered siblings without a redundant turn, and leave uncovered or failed receipts unaffected (verification: unit)
- AC5 — `mcp__workspace__steer_work` steers live headless worker turns via `threadInput.steer` on runtimes that support headless steering (and returns `unsupported` on headless Codex for `dispatch_work`/`cancel_work` fallback), and running work with no runtime activity for 5+ minutes without pending approvals surfaces `stalled: true` in `WorkCard` and `list_work` (verification: unit, renderer)
- AC6 — Concurrent live turns sharing a workspace appear in `list_work().workspaces[].active_turns` and freeze `<active_workspace />` into `$.paReminder` on coordinator inputs (verification: unit)
- AC7 — `assistant_project.policy_override` persists via `PUT /pa/projects/:workspaceId`, overlays shared PA settings for project coordinators and supported project workers, and is editable in `WorkspaceProjectSettings` (verification: unit, renderer)

## Risks

- A 15-second fan-in hold adds bounded latency when a fast worker finishes right before a slower sibling that ultimately takes longer than 15 seconds; failures and `needs_attention` alerts bypass the hold to avoid delaying urgent feedback.
- Removing the `headless` guard on local harness `threadInput.steer` requires `AgentSessionRuntimeService.steerDelivery` to verify exact `(sessionId, turnRef)` delivery ownership so stale steers cannot inject into a subsequent turn.
- Project `policy_override` must remain scoped to coordinator settings and supported worker permission modes; coordinator receipt verification (`hasOtherDeliveryAuthority`) continues to reject unauthorized delivery authority flags on receipts.
