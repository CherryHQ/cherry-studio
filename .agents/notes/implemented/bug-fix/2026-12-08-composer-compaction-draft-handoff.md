# Agent Note: Keep the composer editable during manual compaction

Status: implemented

English | [中文](2026-12-08-composer-compaction-draft-handoff.zh.md)

## Problem

Submitting `/compact` in an Agent session held `isDirectSending` while `AgentComposer` awaited `ai.agent.session.run_slash_command`. Main waited for `connection.compact()` to settle before replying. The composer passed `editable={!isDirectSending}`, leaving the editor at `contenteditable=false` without explanation for tens of seconds in a large session.

An accepted reply called `clearCurrentDraft()` unconditionally. Unlocking the editor alone would let a late reply erase edits made during compaction. A reply to an unmounted composer could also persist an empty draft through `writeAgentDraftCache`.

## Decision

`AgentSessionRuntimeService.handleCompactionStart` publishes `{ status: 'compacting', trigger: 'manual', … }` before calling `compact()`. When the submitting composer observes that state, it marks the pending command as consumed, clears the submitted text, and opens a fresh editable draft. An accepted reply may clear the draft only if it still owns it and the composer is still mounted. The one-time consumed marker tracks ownership even if the user types another identical `/compact`.

The guard at the top of `handleSendDraft` blocks submission throughout manual compaction. The composer reports that restriction through `sendDisabled` and `sendBlockedReason`, using the existing `chat.compaction.compacting` string. The user can compose a follow-up and submit it once compaction ends and the original request settles.

## Alternatives considered

- Queue a follow-up during compaction. This would require compaction-aware draining in `ComposerFollowupQueueService` and a runtime-state scheduling guard. Issue #26809 already permits disabling submission with a visible reason, so adding another state machine was unnecessary.
- Detach the `/compact` IPC request so the renderer stops awaiting it. This would change the completion contract of `run_slash_command`, which the `trimContext` action in `useAgentChatRuntimeState` relies on for the accepted result.
- Show a reason while keeping the editor locked. The user would still spend the compaction window waiting to write the next draft.
- Add a localized string. The existing “Compacting context…” text already explains why sending is blocked.

## Consequences

The session-level compaction cache entry has no request identity. If two composers submit `/compact` for the same session almost simultaneously, the losing composer may clear its own command text before Main rejects its request as busy. The decision accepts this rare race to avoid adding request IDs or changing the IPC contract.

### Acceptance criteria

- AC1 — When manual compaction starts, the submitting composer opens a fresh editable draft. Text entered after that point survives the command reply. (verification: renderer)
- AC2 — Manual compaction blocks submission with the compaction reason, including when the IPC reply arrives before the session leaves the compacting state. The draft can be sent once compaction ends and the request settles. (verification: renderer)
- AC3 — A late reply to an unmounted composer preserves a draft saved by a remounted composer for the same session. (verification: renderer)

## Verification

- AC1 — Renderer tests open a fresh draft when manual compaction starts and preserve it through the completion notice, including when the new text is another `/compact`.
- AC2 — A renderer test checks the disabled reason, attempts submission before and after the IPC reply while compaction is active, and sends the preserved draft exactly once after compaction ends.
- AC3 — A renderer test verifies that the remounted composer's saved draft survives the original reply. Removing only the `composerMountedRef.current` guard makes exactly this case fail (`1 failed | 185 passed`).
- Regression — `pnpm test:renderer src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` passed all 186 tests. The three new behaviour assertions failed against the pre-fix component.
- Regression — `pnpm test:renderer src/renderer/components/composer/__tests__/ComposerSurface.lazy.test.tsx` passed all 34 tests. `pnpm typecheck` and `pnpm lint` both exited 0.

Live Electron verification remains outstanding for ProseMirror focus and IME input, toast visibility, and real compaction.
