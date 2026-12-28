# Agent Note: Deleted replies leave the live overlay

Status: implemented

English | [中文](2026-12-02-deleted-reply-stream-handoff.zh.md)

## Problem

After a streamed reply finishes, a temporary history read failure can leave its last live snapshot available to the message list. A subsequent deletion removes the saved row from the branch. If older pages are still unloaded, the list cannot establish whether the missing reply was deleted and can append the stale snapshot again.

## Decision

The reply handoff uses the saved message ID to confirm removal with the existing message detail endpoint. A `Message` not-found result retires the snapshot for that attempt. A membership notification can trigger another check when the page stays equal, including when a group delete first removes a cached row and then commits. While normal handoff is paused, the check can confirm removal of an unlocated saved reply.

## Alternatives considered

- Interpret every page miss as deletion. A partial page or a temporarily unavailable row can still belong to a valid reply.
- Wait for a new page to trigger another read. A committed delete can leave a previously updated page unchanged, and page refresh can fail independently of the detail read.

## Consequences

An unlocated saved reply can require a detail read in addition to a branch refresh. Transient errors preserve the live fallback. An active reply without a saved ID and a reply waiting for tool approval keep their existing handoff behavior.

## Verification

- Regression — `pnpm test:renderer src/renderer/hooks/__tests__/historyRowProjection.test.ts`: covers partial history, a group deletion with a failed page refresh, and deletion alongside another model waiting for approval.
- Regression — `MP-28`: the Windows Electron message-actions case confirms that deleting a regenerated reply removes it from the visible conversation and the saved branch.
