# Agent Note: Agent session fork availability before the click

Status: implemented

English | [中文](2026-11-03-agent-session-fork-availability.zh.md)

## Problem

At the merge base for #23361 (`07f99c17`), `agentSessionFork.ts` already used `historyActions.fork` to disable Fork and explain `not_turn_boundary`, `legacy_history`, `unsupported_checkpoint` and `runtime_unsupported` from SQLite metadata. A reply that passed those checks could still fail with `history_missing`, `history_corrupt` or `history_changed`. Native group mismatches and Claude `content-replacement` records could also cause `unsupported_checkpoint`, and concurrent changes could invalidate the source (`source_changed`).

## Decision

The read-only main-process probe returns enabled, disabled with an existing reason, or unknown. Each `ai.agent.session.fork_availability` request accepts up to 200 candidates and deduplicates them in input order. Main reads one narrow SQLite snapshot, shares the fork command’s boundary, exclusion and grouping rules, and yields the event loop between candidates. After native validation, one fresh snapshot checks the source, context bindings and retained prefix metadata for changes.

Claude skips blank JSONL lines and compares two reads of the committed prefix, allowing suffix appends. When a `content-replacement` precedes an earlier inherited checkpoint, the SDK moves it to the tail and the inherited prefix loses that record. The probe checks for `history_changed` first, then returns `unsupported_checkpoint` in this case.

`pi-durable` validates checkpoints with `DurableForkCheckpointSchema` and requires a common backend and conversation. The probe opens the store with `openDurableStorage(store, 'ro')`, checks `storage.conversation` and uses conversation-scoped `storage.entry` to verify visibility of the selection and its ancestors. A missing bound store file or conversation yields `history_missing`. An invisible entry or one beyond the selection yields `history_changed`. Unresolved candidates remain unknown when the store is temporarily unreadable.

The renderer revalidates on events with a three-second request deadline. Unknown stays clickable without a disabled reason. The real fork reports failures on click. Failed message menu commands and dialog submissions trigger a fresh probe unless cancelled. The real fork contract, failure reasons, persistence and publication remain unchanged.

## Alternatives considered

- Adding availability to the message DataApi response crosses the data layer's read-only SQLite boundary.
- Adding `dryRun` to `ai.agent.session.fork` changes the existing contract.
- Computing availability from public message anchors in the renderer cannot work: `publicMessageData` removes the anchor, and committed-prefix validation needs the native file.
- Polling every five seconds repeatedly rereads whole files at an unacceptable cost.
- Disabling every unknown would let a probe outage block forks that could succeed.
- A native menu explanation line is deferred; the presentation limitation is described below.

## Consequences

The renderer probes only persisted, successful assistant replies with `historyActions.fork === null`. When a hidden tab becomes visible, it retries unfinished and queued probes and ignores late results from the previous request. The snapshots omit message bodies and tool outputs. A change confined to part content that leaves the prefix metadata unchanged does not invalidate a probe.

Within a batch, Claude normally reads each file twice. Pi shares a read-only store per backend and caches entry visibility per conversation. Requests do not share a cache.

Without user interaction, external repairs are not reflected automatically. The next focus, message event, or new page triggers revalidation.

With `menu.presentation_mode=native`, menu conversion drops the description: the native menu shows a disabled item without its reason, while the cherry menu shows the actual tooltip.

## Verification

- Regression — The shared IPC schema suite (`src/shared/ipc/schemas/__tests__/ai.test.ts`) passes 34 tests.
- Regression — Main tests compare narrow reads with fork bindings across branches, handoffs and clear boundaries, verify imported Pi checkpoints and exclusions, and check that batches yield without hydrating full prefixes.
- Regression — Renderer tests cover history action filtering, React Activity hide and reveal, menu decisions, revalidation and fork dialog failures.
- Regression — On macOS, `tests/e2e/smoke/agentSessionForkAvailability.test.ts` creates a child session, moves the durable database and forces a workspace copy failure. Without a focus event, the Cherry menu disables Fork and shows the missing-history tooltip. Restoring the file and refocusing enables Fork again.
