# Agent Note: First-run login experiment on CN desktop

Status: proposed

English | [中文](2026-12-17-onboarding-login-experiment.zh.md)

## Problem

Changing the first login button changes both authorization and model setup. Comparing only people who finished signing in would hide failures and skips. We need a stable comparison across rollout stages without identifying an installation before its user opts in.

## Proposal

Keep the build flag off by default. Limit recruitment to new CN desktop profiles entering the welcome screen. Fetch public configuration anonymously. In the main process, hash the experiment ID, purpose and canonical installation UUID with SHA-256. Use separate purposes for admission and a fixed equal split. Only candidates see the same privacy choice before either button appears.

After explicit consent, request a durable assignment and check the server result against the local bucket. Both arms use CherryIN during A/A. During A/B, B uses the existing CherryAI path. Preserve skips and manual provider setup. Keep the initial decision outside the restored database. Pause affects new enrollment only. Recheck before starting CherryAI authorization so rollback can restore CherryIN without changing the analysis group.

Record actual exposure, clicks, authorization, model readiness, fallback and skips separately. Track nonempty successful replies and foreground use without sending message contents. Bound the retry queue and discard it on withdrawal. Only trusted services may establish account and transaction links.

## Alternatives considered

Randomizing on every render can change the button after restart. Randomizing only after successful login misses the effect of the button. A single rollout threshold cannot maintain a concurrent control as recruitment grows.

## Acceptance criteria

- AC1 — Disabled builds, existing profiles and installations outside admission keep CherryIN. Increasing admission does not resample them. (verification: unit)
- AC2 — Candidates see a neutral consent choice before a route. Declining sends no assignment request and keeps CherryIN. (verification: renderer)
- AC3 — A/A shows CherryIN in both arms. A/B retains the assignment across startup and pause, respects rollback, retries queued events and stops tracking after withdrawal. (verification: unit)
- AC4 — A clean packaged CN profile completes each real login and model setup path. Skips, fallback, first successful use and foreground return can be distinguished under the original assignment. (verification: packaged artifact)

## Risks

Consent and connectivity limit the population represented. Reinstallation can create another installation. A lost response can leave an assignment without exposure. Confirm the disclosure, account linkage, refund handling and group balance before rollout. Keep financial interpretation pending until both sources reconcile.
