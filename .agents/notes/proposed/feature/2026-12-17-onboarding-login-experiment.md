# Agent Note: First-run login experiment on CN desktop

Status: proposed

English | [中文](2026-12-17-onboarding-login-experiment.zh.md)

## Problem

Changing the first login button changes both authorization and model setup. Comparing only people who finished signing in would hide failures and skips. We need a stable comparison across rollout stages without identifying an installation before the user continues with sharing enabled.

## Proposal

Include the experiment client in every build. The Analytics console controls recruitment. Limit recruitment to new CN desktop profiles entering the welcome screen. Fetch public configuration anonymously. In the main process, hash the experiment ID, purpose and canonical installation UUID with SHA-256. Use separate purposes for admission and a fixed equal split.

Keep a single preselected privacy checkbox. Prefetch anonymous configuration once for up to 30 seconds. Allow 500 ms for candidate screening. Keep skip, manual setup and the checkbox available. Keep CherryIN on timeout or early action and ignore late results.

Show the same Next action to both candidate groups. Only enroll after the checked choice is saved on Next. Verify the assignment before rendering the login option and recording exposure. Earlier skips and manual setup do not enroll. Clearing the checkbox disables collection and keeps CherryIN. Never launch a different provider on failure or rollback. Review the default and disclosure before recruitment.

After consent is saved, the first run can send one admission outcome and configuration revision without an installation or account ID. This estimates coverage separately from randomized samples. Retry withdrawals with backoff. Across a reset, retain only the experiment key and random assignment ID for unacknowledged deletions. Clear them after confirmation. Binding retries must verify the current session, account scope and consent.

Both arms use CherryIN during A/A. During A/B, B uses the existing CherryAI path. Preserve skips and manual provider setup. Keep the initial decision outside the restored database. Pause affects new enrollment only. Recheck before starting CherryAI authorization so rollback can restore CherryIN without changing the analysis group.

Record actual exposure, clicks, authorization, model readiness, fallback and skips separately. Track nonempty successful replies and foreground use without sending message contents. Bound the retry queue and discard it on withdrawal. Payment attribution is off by default. When enabled, a successful sign-in can trigger a five-minute ticket for that provider without a second prompt. Require an active assignment, an unexpired attribution window, and a current data collection choice for the same installation. Review disclosure and permission for account linkage before enabling this flow. Each service binds its own authenticated account and measures payments locally. Analytics accepts only mature group totals with at least ten net payers. On withdrawal, delete the assignment and events, retain the group denominator and notify only the services granted permission to erase their links. Reject stale results computed before the withdrawal.

## Alternatives considered

Randomizing on every render can change the button after restart. Randomizing only after successful login misses the effect of the button. A single rollout threshold cannot maintain a concurrent control as recruitment grows.

## Acceptance criteria

- AC1 — Paused recruitment, existing profiles and installations outside admission keep CherryIN. Increasing admission does not resample them. (verification: unit)
- AC2 — Both groups see the same first step. Only a saved, checked choice on Next enrolls. Early skips and manual setup do not count as exposure. Clearing the checkbox allows continuation. Candidate screening takes at most 500 ms. (verification: unit)
- AC3 — A/A shows CherryIN in both arms. A/B retains the assignment across startup and pause, respects rollback, retries queued events and stops tracking after withdrawal. (verification: unit)
- AC4 — A clean packaged CN profile completes each real login and model setup path. Skips, fallback, first successful use and foreground return can be distinguished under the original assignment. (verification: packaged artifact)

- AC5 — Disabled attribution, an unchecked choice or withdrawal prevents new tickets. Both providers can receive grants under the original assignment without sharing account IDs. (verification: unit)

## Risks

Users who leave before enrollment are absent from the denominator. Consent and connectivity limit the population represented. Reinstallation can create another installation. A lost response can leave an assignment without exposure. Confirm the disclosure, account linkage, refund handling and group balance before rollout. Keep financial interpretation pending until both sources reconcile.
