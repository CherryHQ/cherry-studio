# Agent Note: First-run login experiment on CN desktop

Status: proposed

English | [中文](2026-12-17-onboarding-login-experiment.zh.md)

## Problem

Changing the first login button changes both authorization and model setup. Comparing only people who finished signing in would hide failures and skips. We need a stable comparison across rollout stages without identifying an installation before the user continues with sharing enabled.

## Proposal

Keep the build flag off by default. Limit recruitment to new CN desktop profiles entering the welcome screen. Fetch public configuration anonymously. In the main process, hash the experiment ID, purpose and canonical installation UUID with SHA-256. Use separate purposes for admission and a fixed equal split. Only candidates see the same privacy choice before either button appears.

Use the same welcome layout before and after the privacy step. A single privacy policy checkbox starts checked in this draft. Next works in either state without a second confirmation. With the box cleared, disable data collection and show CherryIN without requesting an assignment. With it checked, save the preference and policy version, request a durable assignment and check the server result against the local bucket. Review the default and disclosure before enabling recruitment.

Both arms use CherryIN during A/A. During A/B, B uses the existing CherryAI path. Preserve skips and manual provider setup. Keep the initial decision outside the restored database. Pause affects new enrollment only. Recheck before starting CherryAI authorization so rollback can restore CherryIN without changing the analysis group.

Record actual exposure, clicks, authorization, model readiness, fallback and skips separately. Track nonempty successful replies and foreground use without sending message contents. Bound the retry queue and discard it on withdrawal. If billing attribution is enabled, ask separately after each provider's first successful sign-in in either arm. Declining does not affect login. Send an audience-specific five-minute signed ticket only after permission. Each service binds its own authenticated account and measures payments locally. Analytics accepts only mature group totals with at least ten net payers. On withdrawal, delete the assignment and events, retain the group denominator and notify only the services granted permission to erase their links. Reject stale results computed before the withdrawal.

## Alternatives considered

Randomizing on every render can change the button after restart. Randomizing only after successful login misses the effect of the button. A single rollout threshold cannot maintain a concurrent control as recruitment grows.

## Acceptance criteria

- AC1 — Disabled builds, existing profiles and installations outside admission keep CherryIN. Increasing admission does not resample them. (verification: unit)
- AC2 — Candidates can open the policy and continue with the box checked or cleared. Clearing it disables collection and keeps CherryIN without enrollment. The checked path requests assignment only after Next. (verification: renderer)
- AC3 — A/A shows CherryIN in both arms. A/B retains the assignment across startup and pause, respects rollback, retries queued events and stops tracking after withdrawal. (verification: unit)
- AC4 — A clean packaged CN profile completes each real login and model setup path. Skips, fallback, first successful use and foreground return can be distinguished under the original assignment. (verification: packaged artifact)

- AC5 — A declined or revoked billing permission issues no ticket. Both providers can receive grants under the original assignment without sharing account IDs. (verification: unit)

## Risks

Consent and connectivity limit the population represented. Reinstallation can create another installation. A lost response can leave an assignment without exposure. Confirm the disclosure, account linkage, refund handling and group balance before rollout. Keep financial interpretation pending until both sources reconcile.
