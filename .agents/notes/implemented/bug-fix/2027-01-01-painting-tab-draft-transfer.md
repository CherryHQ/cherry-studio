# Agent Note: Carry painting drafts with their tab between windows

Status: implemented

English | [中文](2027-01-01-painting-tab-draft-transfer.zh.md)

## Problem

In [#31621](https://github.com/CherryHQ/cherry-studio/issues/31621), detaching a drawing tab opens an empty prompt; returning it restores the old main-window draft. `usePaintingDraft` saves unsent input to renderer-local memory on unmount, while window creation and return delivery happen before source teardown. A tab ID identifies the editing session, but does not transfer its memory.

## Bounded context and domain model

The logical tab owns an unsent painting draft, including the prompt and reference attachments already represented by `CachePaintingDraft`. A window owns the memory cache holding that tab's inactive draft. A transfer is a one-time snapshot of the same editing session, rather than a saved painting or a second editor.

## Ownership and boundaries

`usePaintingDraft` supplies the mounted draft reader to `PaintingDraftTransferService`; the service falls back to the local cache when the page is unmounted. Menu detach, drag detach, and return controls carry the snapshot as `TabTransfer.paintingDraft`. Browser `Blob` attachments use the existing `ConversationDraftAttachment` bytes-and-MIME representation because [Electron IPC cannot carry DOM objects](https://www.electronjs.org/docs/latest/api/ipc-renderer#ipcrendererinvokechannel-args). Main relays it through existing tab delivery or window initialization. `TabsProvider.attachTab` restores it before adding the destination tab, and removes the transfer field from tab state.

The [composer draft ownership proposal](../../proposed/architecture/2026-12-27-composer-draft-ownership.md) governs Chat and Agent conversations. Its ordinary-draft ownership and submission contracts remain separate from this painting-tab handoff.

## Invariants

- The latest unsent draft follows its tab ID; another tab's draft is unchanged.
- `null` explicitly clears the destination's stale draft. An absent field preserves older callers' behavior.
- A draft whose submission has obtained a record is not restored, including when its record arrives during a later visit.
- Prompt content does not enter persisted tab state or transfer logs. Consumed initialization drafts are removed from the main-process initialization store.

## Lifecycle, failure, and recovery

The source captures mounted state before IPC, including edits made since the last page revisit. Attachment conversion finishes before transfer IPC; conversion failure or failed detach keeps the source tab open. The destination replaces its cached draft before rendering, so returning to the original window cannot revive its older copy. Drag gestures retain their latest coordinates while conversion and window creation are pending. Move and drag-end messages wait for successful window creation, including when the pointer was already released.

A detached window acknowledges receipt with `tab.ack_transfer` after restoration. Main accepts this only from a detached window whose initialization tab ID matches, then removes only the draft field. Tab identity remains available for reload. Cold main-window attachment uses the existing `navigation.ack_open_route` cleanup. The existing memory-only lifetime and 24-hour idle draft expiry remain in effect; this change does not add restart recovery.

## Falsifiable assumptions and revisit conditions

One logical tab has one active editing owner after successful transfer. If simultaneous editors or restart recovery become requirements, revisit ordering, attachment lifetime, and persistence together. Renderer integration tests isolate each window's cache and validate request schemas; they do not establish Electron window behavior or CDP coverage.

## Alternatives considered

- Saving only on source teardown misses destination creation and window closure ordering.
- Sharing all painting drafts continuously introduces cross-window readiness and stale-writer concerns beyond moving one tab.
- Storing the snapshot in ordinary tab metadata would retain unsent input in persisted tab state and replay old content.

## Decision

Use an explicit, transient tab handoff containing the current unsent snapshot, with destination restoration before tab creation and scoped acknowledgement of initialization delivery. Keep cached draft selection and submission guards with their existing owners.

## Consequences

Drafts move with the same logical tab without a database migration or continuous cross-window subscription. The transient request and initialization types include a painting draft, while persisted `Tab` remains unchanged. Main's pending delivery queue can retain a draft until its existing delivery path is ready; successful receipt consumes the transfer payload rather than adding it to tab state.

## Verification

- Regression — `TabsProvider.paintingDraft.test.tsx` reproduces empty detached prompts and stale returned prompts against the original production path, then verifies two edited round trips, an explicitly cleared draft, independent tab isolation, absence of handoff data in destination tab state, and preservation of the source on detach or return conversion failure.
- Regression — `usePaintingDraft.test.tsx` verifies that a late submission record prevents a mounted restored draft from being transferred again. It also verifies reference image bytes and MIME after restoration. Existing page and hook draft consumers also pass.
- Regression — `SubWindowService.test.ts` verifies draft delivery in initialization, removal after acknowledgement, and preservation on wrong-tab or non-detached acknowledgements. Existing main navigation, IPC handler, and detached-shell consumers pass.
- Regression — `useTabDrag.test.tsx` holds attachment reading and window creation pending, releases the pointer, then verifies no premature move, the latest release position, and source closure only after successful creation. Existing `AppShellTabBar.test.tsx` consumers also pass.
- Regression — deliberate cached-only snapshots, ignored empty handoffs, revived submitted drafts, dropped initialization drafts, missing renderer forwarding or acknowledgement, raw attachments or missing byte reconstruction, retained initialization drafts, wrong-tab acknowledgements, missing sender guards, early drag moves, and stale drop coordinates fail their distinguishing assertions; restored production passes. These checks exercise renderer and main integration boundaries rather than an Electron end-to-end session.
