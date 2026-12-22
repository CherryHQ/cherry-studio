# Agent Note: First-run login experiment on CN desktop

Status: proposed

English | [中文](2026-12-17-onboarding-login-experiment.zh.md)

## Problem

Changing the first login button changes both authorization and model setup. Comparing only people who finished signing in would hide failures and skips. We need a stable comparison across rollout stages without identifying an installation before the user continues with sharing enabled.

## Proposal

Keep the build flag off by default. Limit recruitment to new CN desktop profiles entering the welcome screen. Fetch public configuration anonymously. In the main process, hash the experiment ID, purpose and canonical installation UUID with SHA-256. Use separate purposes for admission and a fixed equal split.

Keep sign-in and a single preselected privacy checkbox on the original welcome page. Prefetch the anonymous configuration at startup and reuse it once within 30 seconds. Wait up to 500 ms for the initial preview. Skip, manual setup and the checkbox remain available. On timeout or an action before the preview, keep CherryIN and ignore late results. The preview chooses the button locally without creating an assignment or sending events.

Save the privacy choice on sign-in, manual setup or skip. Request a durable assignment only after a candidate keeps the box checked and the save succeeds. Verify the result against the local bucket. Clearing the box disables collection and keeps CherryIN without enrollment. If enrollment fails or the route rolls back, never open the other provider automatically. Review the default and disclosure before recruitment.

Both arms use CherryIN during A/A. During A/B, B uses the existing CherryAI path. Preserve skips and manual provider setup. Keep the initial decision outside the restored database. Pause affects new enrollment only. Recheck before starting CherryAI authorization so rollback can restore CherryIN without changing the analysis group.

Record actual exposure, clicks, authorization, model readiness, fallback and skips separately. Track nonempty successful replies and foreground use without sending message contents. Bound the retry queue and discard it on withdrawal. Payment attribution is off by default. When enabled, a successful sign-in can trigger a five-minute ticket for that provider without a second prompt. Require an active assignment, an unexpired attribution window, and a current data collection choice for the same installation. Review disclosure and permission for account linkage before enabling this flow. Each service binds its own authenticated account and measures payments locally. Analytics accepts only mature group totals with at least ten net payers. On withdrawal, delete the assignment and events, retain the group denominator and notify only the services granted permission to erase their links. Reject stale results computed before the withdrawal.

## Alternatives considered

Randomizing on every render can change the button after restart. Randomizing only after successful login misses the effect of the button. A single rollout threshold cannot maintain a concurrent control as recruitment grows.

## Acceptance criteria

- AC1 — Disabled builds, existing profiles and installations outside admission keep CherryIN. Increasing admission does not resample them. (verification: unit)
- AC2 — Candidates can read the policy and toggle the checkbox on one page. Sign-in, manual setup and skip enroll only after a checked choice is saved. The initial preview waits at most 500 ms. Timeout or opting out keeps CherryIN without enrollment. (verification: renderer)
- AC3 — A/A shows CherryIN in both arms. A/B retains the assignment across startup and pause, respects rollback, retries queued events and stops tracking after withdrawal. (verification: unit)
- AC4 — A clean packaged CN profile completes each real login and model setup path. Skips, fallback, first successful use and foreground return can be distinguished under the original assignment. (verification: packaged artifact)

- AC5 — Disabled attribution, an unchecked choice or withdrawal prevents new tickets. Both providers can receive grants under the original assignment without sharing account IDs. (verification: unit)

## Risks

The preview may influence the decision to continue. Users who leave before acting are absent from the denominator. Consent and connectivity limit the population represented. Reinstallation can create another installation. A lost response can leave an assignment without exposure. Confirm the disclosure, account linkage, refund handling and group balance before rollout. Keep financial interpretation pending until both sources reconcile.
