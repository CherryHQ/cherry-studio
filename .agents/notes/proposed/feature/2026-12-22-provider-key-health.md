# Agent Note: Separate current provider key issues from recovery history

Status: proposed

English | [中文](2026-12-22-provider-key-health.zh.md)

## Problem

A generic authorization failure can describe a gateway or a whole account, not one saved key. Treating every failure as a bad key risks disabling working entries. A recovered entry should not remain a candidate for deletion.

## Proposal

Use only the result of an ordinary authorized request that [dispatch](../../implemented/architecture/2026-11-28-model-retry.md) can attribute to the current saved entry. Record a reason category and time, not raw responses. Do not send background probes. Ignore stale generations and ambiguous evidence. Distinguish an explicit revocation from an ordinary authentication failure. For an invalid-key signal, require three independent failures in an hour before flagging. A success or replacement resets that count.

Keep automatic disabling off by default. Allow balance notices without disabling for one provider. Neither setting changes retry, billing or access rules. Re-enabling or later success moves a flag to history. Confirm bulk actions against current faults, not historical indicators. Clearing history is not deletion.

## Alternatives considered

- Probe all saved keys. This adds traffic and cost and still cannot disambiguate account-wide failures.
- Keep a permanent red flag. A single old failure then looks like a current incident.

## Acceptance criteria

- AC1 — An ambiguous 401, rate limit or permission denial never disables an entry. Three independent attributable invalid-key failures within an hour can flag the current entry only. (verification: unit, owner: credential health)
- AC2 — A late failure cannot affect a replaced entry. A balance-only notice never enters the active fault queue or changes the provider deadline. (verification: integration, owner: ProviderService)
- AC3 — A recovered entry is excluded from destructive actions. Clearing history preserves all credentials and enabled states. No new provider requests are made. (verification: renderer, owner: provider settings)

## Risks

False attribution is more costly than an unclassified failure. Never let an uncertain diagnostic mutate a credential.
