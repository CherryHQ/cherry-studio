# Agent Note: Task-level token consumption controls

Status: proposed

English | [中文](2026-12-01-task-token-consumption-controls.zh.md)

## Problem

A single ordinary user message to an Assistant can trigger many background model calls, web lookups, and tool executions with no pre-execution confirmation and no per-call cost breakdown, producing uncontrolled ("black box") token consumption (issue #25333). Users cannot foresee, approve, or audit what a task will consume before the cost is incurred.

## Proposal

Add task-level consumption controls to the Assistant chat runtime: (1) a pure, framework-agnostic policy core (`shared/ai/taskTokenControl.ts`) that classifies task risk and resolves effective per-task budgets; (2) pre-execution confirmation, on by default for tasks involving web search/fetch, MCP tools, or delegation, enforced by forcing those tools inline with `needsApproval` so the existing approval cards fire instead of adding a new IPC protocol; (3) a per-task total-token budget enforced as a loop stop condition that halts with an explicit budget error; (4) a global `chat.task.auto_multi_step_enabled` master switch — when off, every multi-step tool task requires confirmation; (5) a per-call token breakdown in the message details UI sourced from persisted usage records; (6) global and per-assistant settings with fail-open defaults that preserve current behavior when unset.

## Alternatives considered

- A new blocking pre-send modal dialog with exact cost estimates: richer UX but requires a new IPC protocol and composer plumbing across chat and agent surfaces; deferred in favor of reusing the existing per-tool approval path.
- Exact pre-execution token prediction: infeasible without running the loop; this layer shows no estimate and instead bounds consumption with per-tool approval plus the budget breaker.
- Silently capping or disabling tools without user involvement: preserves budget but removes user agency; approval plus breaker keeps the user in control.

## Acceptance criteria

- AC1 — A task that would auto-run web search, MCP tools, or delegation prompts for approval by default before any side-effecting call. (verification: unit)
- AC2 — A completed multi-step message shows a per-call token breakdown with input/output/total per billed request. (verification: renderer)
- AC3 — A task exceeding its configured total-token budget stops with an explicit budget error instead of running unbounded. (verification: unit)
- AC4 — Turning the global auto-multi-step switch off forces confirmation for every multi-step tool task. (verification: unit)

## Risks

Forcing approval changes existing auto-run behavior for web/MCP users — mitigated by default-on confirm with per-assistant and global opt-outs. Deferred-tool exposition interplay: forced-prompt tools stay inline so the SDK native gate fires, and `tool_invoke` refuses approval-gated tools as a backstop. Preference additions are manual edits pending generator sync.

Scope limits (intentional non-goals for this layer): caller-owned requests (Pi Agent, API gateway) keep their existing permission rules and never enter this policy; agent-session streams divert into the agent-session runtime before the AI-SDK parameter pipeline this layer hooks, so they receive neither the forced approvals nor the budget stop; temporary topics (Quick Assistant) are exempt because an approval pause there cannot resume via `continue-conversation`; when task confirm withholds a provider-native route on a model without function-call support, the request runs without that capability (fail closed) rather than looking anything up pre-approval.
