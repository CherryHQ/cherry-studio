# Agent Note: Cherry Cloud ownership convergence

Status: implemented

English | [中文](2026-11-08-cherry-cloud-ownership-convergence.zh.md)

## Problem

The subscription stack has merged at `b22aae1dd46d2cacae5c35dba95412a4420e42ab`. Authentication, subscription clicks, refreshes, selector offers, queued submission and native error replay have overlapping coordination paths. Delayed callbacks can finish one login twice, an older click can replace a newer click, and a queued Chat item can be judged against the editor's current model.

The user authorized implementation of the previously discussed architecture and selected business-contract and external-protocol preservation, allowing confirmed defect fixes. This note records that scope; its proposed status does not claim a GitHub Spec approval or completed acceptance.

## Decision

### Owners and dependencies

Keep `CherryCloudService` as the main-process owner of credentials, authorization completion, account generations, HTTP facts, refresh publication and the subscription operation. Renderer sends one subscription command. Concurrent clicks across windows share the existing in-flight operation; the first admitted request supplies the sender until it settles. Sign-out releases the operation so a new account need not wait for an old browser call; late completion cannot release its replacement. Main validates the current account scope and managed sender immediately before opening the trusted account portal. Closing that sender prevents the portal without cancelling authentication shared with other callers.

Serialize full account refreshes with the existing `Sequencer`. Each caller receives its own typed outcome. Publish one scoped, locally sequenced receipt with explicit endpoint freshness and reason. Lightweight provider authorization remains separate from sales-plan refresh. Notification cursors advance only after successful refresh for the same connection and scope. Renderer hooks project the receipt instead of refetching independent mirrors or guessing notification provenance from elapsed time.

Keep the generic model selector unaware of Cloud plans and authentication. Cloud composition supplies real-model presentation and distinct action rows. Offers cannot be selected, pinned or submitted as models. Preserve filtering, keyboard navigation, virtualization and general/agent differences.

The follow-up queue owns drafts, ordering and submission handoff, without quota advice or account-change wakeups. Chat submits the targets captured in each queued payload. A queued new Agent turn resolves the latest Agent configuration at launch; an active turn keeps its captured target. Unaccepted submissions retain their drafts; accepted submissions leave the queue and subsequent execution failures belong to the conversation. Existing provider entitlement checks and the server's request-time quota decision remain authoritative. Quota recovery does not trigger automatic resubmission. A future recovery feature must use an explicitly registered scheduled task that enters the existing submission path; no such task is introduced here.

The portable Claude adapter owns validated live and archived native rejection facts. Product code decorates those facts without inferring errors from message text. No global subscription manager, second session owner or new database table is introduced.

### Preservation and deliberate corrections

Preserve PKCE/state/loopback validation, signed requests, credential persistence before session publication, token-refresh single flight, waiter cancellation, local-first logout, retry/idempotency rules and quota-refusal floors. The quota-refusal floors are superseded by the [quota refusal fix](../../archived/bug-fix/2026-11-16-cherry-cloud-quota-refusal-snapshot.md): a quota pool is exhausted only when a window's settled usage reaches its limit. Preserve HTTP methods, paths, query/body fields and response parsing; public and account plan DTOs remain distinct. Preserve existing model row identity, active/upcoming semantics and edition behavior.

Deliberate corrections are one terminal login result, one in-flight subscription operation across windows, no stale-account portal or receipt, retryable failed notification refresh, queued submission independent of the editor's quota state, distinct quota and ordinary rate limits, accurate dynamic Free filtering, and no fabricated unsubscribed state while plans are unknown. These corrections must have code-backed counterexamples and contract tests.

### Verification boundary

Use the merged commit above as the immutable comparison baseline. Verify preserved observable business and wire contracts, not incidental calls or existing defects. Check bounded concurrent event orders against explicit invariants and exercise actual TypeScript paths with controlled scheduling and generated inputs. Demonstrate that deliberate broken real-code variants fail the checks, then restore and rerun them. Record covered files, functions, bounds and the verified commit in the PR's verification evidence.

Offline endpoint fixtures and native SDK tests do not establish live backend compatibility. Local receipt sequence is not a server transaction revision. A model-checking pass does not prove unmodeled JavaScript, operating-system browser behavior or server implementation. Report these limits alongside focused tests, type checks and Electron evidence.

## Alternatives considered

- Centralize subscription, model policy and runtime execution in one manager: introduces a second owner across independent lifecycles. Retain existing owners and narrow contracts.
- Keep status listeners and independent SWR fetches with more guards: preserves duplicate completion and freshness writers. Make operation completion and refresh receipts explicit.
- Defer queued drafts using client quota snapshots and wake them on account refresh: couples submission scheduling to cached business advice and duplicates the request owner's target resolution. Submit through the existing path and leave execution refusals with the conversation; scheduled quota-recovery retries remain out of scope.
- Require exact buggy trace equivalence: would retain known races. Preserve business and external contracts with enumerated, verified corrections instead.

## Verification

- AC1 — Single terminal authentication outcome across callback, cancellation, expiry, and shutdown is implemented in `src/main/services/cherryCloud/CherryCloudService.ts` and `src/main/services/cherryCloud/CherryCloudLoopbackCallback.ts`, and verified in `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts` and `src/main/services/cherryCloud/__tests__/CherryCloudLoopbackCallback.test.ts`.
- AC2 — Shared cross-window subscription/portal operation with first-sender scoping and stale-account fencing is implemented in `src/main/services/cherryCloud/portalSignIn.ts` and `src/main/services/cherryCloud/CherryCloudService.ts`, and verified in `src/main/services/cherryCloud/__tests__/portalSignIn.test.ts` and `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`.
- AC3 — Sequenced per-caller refresh settlement, scoped freshness receipts, and renderer projection without independent mirrors are implemented in `src/main/services/cherryCloud/CherryCloudService.ts` and `src/main/services/cherryCloud/contracts.ts`, and verified in `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`, `src/main/services/cherryCloud/__tests__/contracts.test.ts`, and `src/renderer/hooks/__tests__/useCherryCloudReceipt.test.ts`.
- AC4 — Retryable SSE notification failure/cancellation without acknowledging unprocessed changes is implemented in `src/main/services/cherryCloud/CherryCloudNotificationService.ts` and verified in `src/main/services/cherryCloud/__tests__/CherryCloudNotificationService.test.ts`.
- AC5 — Generic selector isolation from Cloud policy and non-selectable offer action rows are implemented in `src/renderer/components/cherryCloud/CherryCloudModelSelector.tsx` and `src/renderer/components/cherryCloud/useCherryCloudModelSelectorData.ts`, and verified in `src/renderer/components/cherryCloud/__tests__/CherryCloudModelSelector.test.tsx`, `src/renderer/components/cherryCloud/__tests__/useCherryCloudModelSelectorData.test.ts`, and `src/renderer/hooks/__tests__/useCherryCloudModelAvailability.test.ts`.
- AC6 — Captured-target follow-up queue delivery independent of client quota snapshots and non-retrying execution errors are implemented in `src/renderer/components/composer/useFollowupQueue.ts` and `src/renderer/components/composer/QueuedFollowupsDock.tsx`, and verified in `src/renderer/components/composer/__tests__/useFollowupQueue.test.tsx`, `src/renderer/components/composer/__tests__/QueuedFollowupsDock.test.tsx`, and `src/renderer/hooks/__tests__/useCherryCloudQuotaExhaustion.test.tsx`.
- AC7 — Distinct quota, rate-limit, auth, and entitlement failure classification across live and archived native paths is verified in `src/main/services/cherryCloud/__tests__/contracts.test.ts`, `src/main/services/cherryCloud/__tests__/autoModelPolicy.test.ts`, and `packages/agent-runtime-claude-code/tests/invocations.test.ts`.
- AC8 — PostHog has been removed from `package.json`, `src/main/`, and `src/renderer/` (source scan returns zero PostHog references).
- AC9 — Preserved PKCE/signing/HTTP contracts and security boundaries are verified in `src/main/services/cherryCloud/__tests__/crypto.test.ts`, `src/main/services/cherryCloud/__tests__/cloudOrigin.test.ts`, `src/main/services/cherryCloud/__tests__/machineCode.test.ts`, `src/main/services/cherryCloud/__tests__/defaultModelAdoption.test.ts`, and `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`.
- AC10 — Obsolete coordination paths are removed and owning architecture is documented in `src/main/services/cherryCloud/README.md`, with converged Main and Renderer suites passing across `src/main/services/cherryCloud/__tests__/` and `src/renderer/components/cherryCloud/__tests__/`.

## Consequences

- No live backend environment is available. Private ready-frame assumptions must remain explicit; local contract checks cannot certify server deployment behavior.
- Account, plans and models are separate observations. Failed reads preserve stale facts rather than manufacturing a current combined snapshot.
- An accepted submission may become a failed conversation message when the server refuses quota; it is not restored to the draft queue or automatically retried when quota recovers.
- Native archive metadata must be demonstrated from the pinned SDK's real producer and stored records before exposing a portable fact.
- Broad UI consumers make partial migration unsafe. Migrate each caller and delete obsolete paths within this change; keep unrelated behavior and files outside scope.
