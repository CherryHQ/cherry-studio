# Agent Note: Arbitrary-message fork with rebuilt native context

Status: implemented

English | [中文](2026-12-26-arbitrary-message-fork-with-rebuild.zh.md)

## Problem

Agent session Fork accepted only a successful assistant reply carrying a valid native checkpoint from a fork-capable runtime (Claude Code or Pi Durable). Failed or paused replies, legacy or imported histories without checkpoints, and every local runtime (Codex, Cursor, ACP, bundled local agents) were rejected with `not_turn_boundary`, `legacy_history`, `unsupported_checkpoint`, or `runtime_unsupported`. For a failed reply the menu showed the `not_turn_boundary` message even when it was the only assistant reply, which obscured that the turn did not complete.

Edit-and-resend had the same checkpoint gate: any noninitial edit required a valid native checkpoint before the edited input, so older checkpoints, imported-history continuations, and native history drift blocked edits (issues #29367, #29702, #27106) even though replacing the branch is a product operation.

The product conversation already owns a generic rebuild path: a fresh native context with `handoffCutoffMessageId` initialized from `inspectTurnBranchTx` / `resolveExecutionTransition` injects model-only reference history through `readSessionHistory` on first submission. Imports, cross-runtime reassignment, retired-runtime continuation, and missing native storage already use it.

## Decision

Offer Fork at every settled product message boundary: any placed assistant message in `success`, `error`, or `paused` status, and any ready user input (not a queued delivery, steer, or unplaced input). Intermediate display slices stay out of scope; a Run still exposes actions only at its final content boundary.

1. **Native first.** Use the runtime's native fork when the selected boundary and every native context group in the retained prefix carry valid checkpoints. Keep the existing publication, checkpoint remapping, workspace targets, task-run fork, and edit-and-resend rules unchanged.
2. **Rebuild fallback.** When native fork is unavailable — no checkpoint, malformed or foreign checkpoint, failed or paused reply, unsupported runtime, or a native preparation error reporting missing, changed, corrupt, or unsupported history — publish the copied product prefix as a child with no native context or checkpoint. The first turn of that child resolves `create_fresh` with its `handoffCutoffMessageId` at the copied branch head, so the existing reference-history handoff seeds the new native context. Workspace, source-change, cancellation, and operation errors still fail with the existing cleanup and rollback behavior.
3. **Availability.** Main returns `fork: null` for every rebuildable boundary. `not_turn_boundary` remains only for pending assistant replies, intermediate display slices, and user inputs that are not ready boundaries; user messages without a forkable boundary hide the action rather than showing a disabled tooltip. The UI does not tell the user whether the result used a native checkpoint or a rebuilt context.
4. **Session-level Fork.** The session menu uses its latest message whenever that message reports `fork: null`, instead of requiring a successful assistant reply.
5. **Edit-and-resend rebuild.** Ready user inputs are editable without a native checkpoint. Native fork is still preferred when the preceding boundary is forkable; otherwise — and on native history or checkpoint preparation failures — the edit reserves a fresh pending context whose handoff cutoff stops before the replacement input (the edited input for Claude Code/local; the retained parent for Pi Durable), replaces the branch, and seeds reference history on the first dispatch. Claude Code, Pi Durable, and local runtimes reserve their runtime identity; Claude native edits keep the checkpoint's source config directory, while rebuilt edits resolve the current provider's config directory (including the user's CLI-login directory for external CLI providers); steer, unplaced, delivery, pending, busy, and changed-history targets keep their existing refusals.

`readSessionHistory` omits UI-only `data-error` and `data-agent-session-fork` parts, and withdrawn paused user inputs stay outside fork/edit boundaries and reference history so rebuilt context carries only conversation the model received. Task-run forks use the same native-or-rebuild fork policy; a failed prepared fork still falls back to the task-run fresh background session with its audit reason.

## Alternatives considered

- Keep checkpoint-only Fork and ask the user to confirm a rebuilt-context fork. Rejected because the host already decides fidelity internally and a prompt adds friction without changing the result.
- Rebuild native transcripts per harness from product messages. Rejected because it duplicates Claude JSONL and Pi durable storage formats, compaction references, and checkpoint mappings; the existing reference-history contract is harness-independent.
- Capture checkpoints for every part or intermediate display slice. Rejected for this phase because it does not cover failed replies, legacy data, or local runtimes, and part-level fork semantics need separate UI and prefix rules.
- Derive a predecessor checkpoint for user-message forks. Rejected because a user input is not a native answer boundary; rebuilding is the generic behavior for that position.

## Consequences

- A rebuilt context is lossy: reference history truncates long tool outputs (1,500 characters) and errors (256 characters), omits compaction state and native signatures, and never restores workspace files. Native checkpoints stay preferred whenever available.
- A fallback after partial native preparation can leave an inert prepared native conversation retained in a shared store, as required by the existing publication recovery contract.
- Forking at a user input ends the child branch with that input, so the next model submission sees it again as reference history before the new prompt.
- Rebuilt edits inherit the same reference-history truncation and omit native compaction state; native checkpoints remain preferred whenever available. A local runtime edit now relies on reference history instead of being hidden.

## Verification

- AC1 — Any placed assistant message in `success`, `error`, or `paused` status and any ready user input offers Fork without a checkpoint requirement; pending assistant messages, non-ready user inputs, and non-final display slices remain unavailable. Verified by `src/main/ai/agentSession/fork/__tests__/historyActions.test.ts` and `src/renderer/pages/agents/messages/__tests__/agentMessageListAdapter.test.tsx`.
- AC2 — When the selected boundary and every native context group have valid checkpoints, Fork uses the runtime's native fork and binds the remapped checkpoints and resume token in the child. Verified by `src/main/ai/agentSession/fork/__tests__/publication.test.ts` and `src/main/data/services/__tests__/AgentSessionMessageService.test.ts`.
- AC3 — Fork of a message without a usable checkpoint (missing, malformed, foreign, failed reply, or unsupported runtime) publishes the product prefix in a child with no native context or checkpoint, and never invokes the driver's native fork. Verified by the same fork publication and data-service suites.
- AC4 — The first submission in a rebuilt child resolves a fresh native context whose handoff cutoff is the copied boundary, and `readSessionHistory` supplies the copied product prefix. Verified by `publication.test.ts` and `src/main/ai/agentSession/__tests__/sessionHistory.test.ts`.
- AC5 — Native preparation failures caused by missing, changed, corrupt, or unsupported history fall back to a rebuilt child, while workspace, source-change, and cancellation errors keep the existing failure and cleanup path. Verified by `publication.test.ts`.
- AC6 — Session-level Fork accepts the latest message when it reports `fork: null`; existing fork-source markers and workspace copy/provision rules are unchanged, and task runs fork the newest successful assistant reply with the same native-or-rebuild fallback. Verified by main and renderer tests.
- AC7 — Any ready user input is editable without a native checkpoint; steer, unplaced, delivery, missing-parent, pending, busy, and changed-history targets keep their existing refusals. Verified by `historyActions.test.ts`, `AgentSessionMessageService.test.ts`, and renderer message-edit tests.
- AC8 — Edit-and-resend prefers native fork when the preceding boundary is forkable; otherwise it rebuilds via a pending context whose handoff cutoff stops before the replacement input (the edited input or retained parent by runtime, with Claude using the resolved provider config directory), covering Claude Code, Pi Durable, and local runtimes, and falls back to rebuild on native history/checkpoint failures while preserving workspace/source/cancel failures. Verified by `publication.test.ts`, `src/main/ai/runtime/claudeCode/__tests__/claudeContext.test.ts`, `src/main/ai/agentSession/__tests__/localEditRebuild.test.ts`, and `src/main/ai/streamManager/context/__tests__/AgentChatContextProvider.test.ts`.
