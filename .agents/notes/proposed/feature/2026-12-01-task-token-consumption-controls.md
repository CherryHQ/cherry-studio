# Agent Note: Task-level token consumption controls

Status: proposed

English | [中文](2026-12-01-task-token-consumption-controls.zh.md)

## Problem

A single ordinary user message to an Assistant can trigger many background model calls, web lookups, and tool executions with no pre-execution confirmation and no per-call cost breakdown, producing uncontrolled ("black box") token consumption (issue #25333). Users cannot foresee, approve, or audit what a task will consume before the cost is incurred.

## Proposal

Add task-level consumption controls to the Assistant chat runtime: (1) a pure, framework-agnostic policy core (`shared/ai/taskTokenControl.ts`) that classifies task risk and resolves effective per-task budgets; (2) pre-execution confirmation, on by default for tasks involving web search/fetch, MCP tools, delegation, or image generation, enforced by forcing those tools inline with `needsApproval` so the existing approval cards fire instead of adding a new IPC protocol; (3) a per-task total-token budget enforced as a loop stop condition that halts with an explicit budget error, counting every billed call the task makes — loop steps plus context-compaction summaries and tool-call repair generations, which run outside the SDK steps; (4) a global `chat.task.auto_multi_step_enabled` master switch — when off, every multi-step tool task requires confirmation; (5) a per-call token breakdown in the message details UI sourced from persisted usage records; (6) global and per-assistant settings with fail-open defaults that preserve current behavior when unset.

## Alternatives considered

- A new blocking pre-send modal dialog with exact cost estimates: richer UX but requires a new IPC protocol and composer plumbing across chat and agent surfaces; deferred in favor of reusing the existing per-tool approval path.
- Exact pre-execution token prediction: infeasible without running the loop; this layer shows no estimate and instead bounds consumption with per-tool approval plus the budget breaker.
- Silently capping or disabling tools without user involvement: preserves budget but removes user agency; approval plus breaker keeps the user in control.

## Acceptance criteria

- AC1 — A task that would auto-run web search, MCP tools, delegation, or image generation prompts for approval by default before any side-effecting call. (verification: unit)
- AC2 — A completed multi-step message shows a per-call token breakdown with input/output/total per billed request, including compaction summaries and repair generations. (verification: renderer)
- AC3 — A task exceeding its configured total-token budget stops with an explicit budget error instead of running unbounded; the total includes compaction and repair calls made outside the loop steps. (verification: unit)
- AC4 — Turning the global auto-multi-step switch off forces confirmation for every multi-step tool task. (verification: unit)

## Risks

Forcing approval changes existing auto-run behavior for web/MCP users — mitigated by default-on confirm with per-assistant and global opt-outs. Deferred-tool exposition interplay: forced-prompt tools stay inline so the SDK native gate fires, and `tool_invoke` refuses approval-gated tools as a backstop. Preference additions are manual edits pending generator sync. Auxiliary-call accounting: compaction summaries (turn-start, in-loop, overflow recovery) are recorded as usage rows on the turn's assistant message and charged to a live per-request counter the budget stop reads, and repair generations report their usage to the same counter, so the cap and the breakdown cover every billed call; a multi-model turn charges its shared turn-start fold once, to the first model's placeholder, and carries that charge as the budget seed on every sibling's request so a fold that alone reached the cap refuses all siblings pre-flight (the manager launches them in parallel).

Scope limits (intentional non-goals for this layer): caller-owned requests (Pi Agent, API gateway) keep their existing permission rules and never enter this policy; agent-session streams divert into the agent-session runtime before the AI-SDK parameter pipeline this layer hooks, so they receive neither the forced approvals nor the budget stop; temporary topics (Quick Assistant) force confirm like persistent assistant turns — their approval resume runs through the temporary provider's `continue-conversation` support against the in-memory store (decisions applied there, continuation terminalizes by replacing the paused reply in place), including in the Quick Assistant window; when task confirm withholds a provider-native route on a model without function-call support, the request runs without that capability (fail closed) rather than looking anything up pre-approval.
