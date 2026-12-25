# Agent Note: Keep newer agent drafts across stale composer unmounts

Status: implemented

English | [中文](2026-12-24-agent-composer-draft-revision.zh.md)

## Problem

Work and Scheduled tasks can mount the same agent session in two tabs of one renderer window. Both composers read and write the renderer-memory `agent.composer_draft.session_<id>` entry. A stale composer retaining draft A still ran its unmount cleanup after another tab had saved draft B, so `persistFinalDraft()` wrote A over B and the newer draft was lost when the session reopened (#29900).

## Decision

Track a monotonic revision for each agent draft cache key on every write. Each composer records the revision it last observed or wrote. Ordinary persistence and clearing stay unconditional because local edits trigger them. The final unmount flush calls `writeAgentDraftCacheIfCurrent`, which writes only while the cache still has the composer's expected revision. If another composer has written since, the stale composer skips its final write. A later local edit in any still-mounted composer writes normally and takes ownership.

## Alternatives considered

- Compare serialized drafts before the final write: this requires deep comparison of attachments and tokens, and identical content still advances ownership.
- Always skip the final unmount write: edits made after the last reactive persistence are lost, including managed-sync token changes that the composer's shadow state never sees.
- Keep one draft cache per tab: this breaks the intentional same-session draft contract, so reopening the session from another tab loses the draft.

## Consequences

The latest composer write wins across tabs. Closing a stale tab no longer overwrites a newer draft in another tab. Revisions live in renderer memory alongside the renderer-memory draft cache and are not shared across windows. Existing cross-window handoff continues to serialize and append drafts explicitly.

## Verification

- Regression — `AgentComposer.test.tsx` with `keeps a newer draft written by another mounted composer when a stale composer unmounts`: two composers share one session, the first retains draft A, the second saves B, unmounting the first keeps B, and a reopened composer restores B. The test failed on baseline with `draft A` and passed after the fix.
- `pnpm test:renderer` over `agentDraftCache.test.ts` and `AgentComposer.test.tsx`: 2 files, 211 tests passed.
