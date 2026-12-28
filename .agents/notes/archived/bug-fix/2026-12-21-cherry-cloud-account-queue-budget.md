# Agent Note: Start Cherry Cloud account-read budgets at the head of the queue

Status: implemented

English | [中文](2026-12-21-cherry-cloud-account-queue-budget.zh.md)

## Problem

`CherryCloudService` runs model syncs and full account refreshes one at a time through one `Sequencer`. Each read armed its 30-second timeout when it was enqueued. Behind a slow Cherry Cloud, a read could spend most or all of that budget waiting behind an earlier read. It then timed out before it sent a request.

- A model sync that timed out left the model picker on "no available models" until the renderer polled again 60 seconds later.
- A full refresh that timed out returned `aborted` and published nothing. The subscription page's initial load then had no data and no error, so it showed "Loading subscription usage" indefinitely.
- Start-up and notification reconnects also queued several reads of the same account, catalog and plans. This added load to a server that was already slow.

## Decision

- The 30-second budget of a model sync or full refresh starts when the read reaches the head of the queue. Service stop, account changes and a caller's signal still end the wait at once. The optional gateway catalog settles before the deadline measured from the same moment.
- A model sync returns the model result of a full refresh that finished after the sync was requested and belongs to the same session generation. It does not read the same account and catalog again.
- Full-refresh callers for the same scope that arrive before a queued refresh starts share that run and its result. Its reads happen after every one of those requests, so the shared result is fresh enough for each caller. A caller that arrives after a run has started queues a new run. A request for a previous account returns `superseded` at once, so it cannot take the queued slot from the current account. A caller's signal only ends its own wait; the shared run stays bounded by its own budget and by service cancellation.
- `useCherryCloudPlans` treats an `aborted` or `failed` initial refresh as an error. It retries once by itself, and the subscription page shows its existing failure state with a Retry button instead of an endless loading state. Once a later refresh publishes plans, the failed initial load no longer counts as the page's error.

## Alternatives considered

- Raise the timeout. Waiting in the queue would still consume the larger budget, and a dead connection would hold every later read for longer.
- Run reads concurrently instead of through the `Sequencer`. The queue orders receipts and prevents stale account publication. The [ownership Spec](../../proposed/architecture/2026-11-08-cherry-cloud-ownership-convergence.md) depends on that ordering.
- Skip the full refresh when the notification stream reconnects after a recent success. Notifications commit cursors only after a full refresh succeeds in the same connection, so this would break that contract. Coalescing queued refreshes already removes the repeated reads.
- Keep the last model list or plans across restarts, or let a chat request proceed when the availability check cannot complete. Both relax the fail-closed rule on unknown facts. They need a separate product decision.

## Consequences

- One queued read can still wait behind several earlier reads. Each earlier read is bounded by its own 30 seconds, so the total wait is bounded by the queue depth.
- Leaving callers no longer abort the HTTP reads of a shared refresh. Those reads continue for at most 30 seconds.
- A published receipt carries the reason of the caller that queued the run. Renderer code does not branch on receipt reasons.
- A slow Cherry Cloud still delays the first successful read. This change stops the client from discarding answers that would have arrived in time and from repeating identical reads.

## Verification

- Regression — `CherryCloudService.test.ts` "behind a slow Cloud": with each Cloud reply delayed 20 seconds, a model sync queued behind a failing refresh still returns models, and a full refresh queued behind a failing sync still refreshes plans. Before the change these cases timed out or returned `aborted`.
- Regression — `CherryCloudService.test.ts` "answers a model sync from the refresh that ran ahead of it in the queue": the sync reuses the refresh result, and the catalog is read once.
- Regression — `CherryCloudService.test.ts` "reads once for full refreshes that queue up before one starts": three queued callers cause one plans read, an aborted caller returns `aborted` without stopping the others, and a request for a previous account returns `superseded` without starting a second read.
- Regression — `SubscriptionSettings.test.tsx` "when Main abandons the first refresh": an `aborted` initial refresh shows the failure state with Retry, a single automatic retry loads the plans, and a manual Retry that loads plans clears the failure state.
