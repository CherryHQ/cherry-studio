# Agent Note: Unify resumed subagent flow with its spawn anchor

Status: implemented

English | [中文](2027-01-02-subagent-resume-flow-anchor.zh.md)

## Problem

A parent's Claude Code `SendMessage` continuation targets the same native child task as the original subagent spawn, but carries a new tool call id and SDK `run_id`. The child archive remains keyed by the spawn tool call, and the task event stream dropped `run_id`. Clicking the continuation looked up an unknown tool call and showed only the resuming receipt; `applyAgentTaskEvent` also kept a terminal status and overwrote the spawn anchor, so the overview stayed completed and its entries opened the broken view.

## Decision

Propagate SDK `run_id` as `runId` on task events. Main's task-event cache rejects a frame naming an older run, while renderer task state treats a newer run or a changed trigger as reopening and preserves the first-seen spawn anchor. Agent flow entry points resolve a continuation call to its spawn anchor using spawn and continuation tool parts, subagent identifiers, and task events before opening a flow tab. `SubagentStatusContext` keeps resume calls out of spawn links and lets spawn task events refine session links. Overview, background tasks, cards, and nested flows pass the task id and normalize the flow target; the tab matches either the spawn anchor or the task id.

## Alternatives considered

- Keeping the flow tab keyed by the continuation call and adding a child archive alias: stale task events would still corrupt status and link ownership, and historical sessions lack continuation links.
- Mutating stored tool call ids or message parts to merge runs: this rewrites historical parts and obscures each exact child run.
- Resolving only inside the click components: nested and restored flows still need the shared anchor and status contract.

## Consequences

Resumed runs append to the same child conversation view and status reflects the latest run, including legacy sessions without `runId` where a new trigger call id reopens a completed task. `runId` is optional in persisted UI part data, so existing rows remain valid; run ordering relies on the monotonically increasing SDK run ids already used by the runtime owner. The continuation card keeps its own trigger identity while flow links point at the spawn anchor and also match by task id.

## Verification

- Regression — `pnpm test:renderer src/renderer/pages/agents/components/AgentRightPane/__tests__/agentRightPaneProjection.test.ts src/renderer/pages/agents/components/AgentRightPane/__tests__/AgentRightPane.test.tsx src/renderer/components/chat/messages/tools/__tests__/AgentToolRenderer.test.tsx src/renderer/components/chat/messages/tools/agent/__tests__/AgentExecutionTimeline.test.tsx src/renderer/pages/agents/components/__tests__/AgentSessionBackgroundTasks.test.tsx` covers resumed reopen and late-frame guards, anchor resolution, unified flow title and status, and resume/spawn link retention.
- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/ClaudeRuntimeState.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts src/main/data/services/__tests__/AgentChildArchive.test.ts` covers runId mapping, the stale-before-new task event cache guard, and the continued child archive remaining keyed by its spawn tool call.
- Regression — An isolated Electron replay with a seeded profile and fixture database covers three subagent resume fixtures (legacy in-progress, runId in-progress, completed). Overview, continuation card, and spawn row entries all open one flow tab showing the full child conversation with the appended continuation; no resuming-only view appears. The baseline replay shows the resuming-only receipt and stale completed overview status. Background-task entry wiring is covered by renderer tests.
