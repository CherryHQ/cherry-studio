# Agent Note: CherryIN host single source of truth

Status: implemented

English | [中文](2026-12-24-cherryin-host-source-of-truth.zh.md)

## Problem

CherryIN host selection lived in three places that disagreed (#26842): the settings dropdown offered `open.cherryin.net` and `open.cherryin.ai`, the main-process allowlist accepted only `.ai` and `.dev`, and the OAuth account card, token-page URL, and onboarding flow pinned `.ai`. Selecting `.net` was rejected with `Unauthorized API host` by the same process that had to serve it, stored `.cc` endpoints were rejected, and a `.dev` host that passed the allowlist refreshed tokens against `.ai` and failed as an expired session.

## Decision

`src/shared/utils/cherryin.ts` owns the canonical host lists. The dropdown offers `.net` and `.ai`; the executable allowlist additionally keeps legacy `.cc` so configs already stored with it keep working end-to-end; `.dev` is removed because no UI or product path offers it. The default host is `.net`, matching the provider registry base URL, the ai-sdk provider default, and the dropdown's first option. `getCherryInApiHost(provider)` derives the OAuth/balance/console host from the hostname stored in the provider's primary endpoint config when that hostname is an allowlisted CherryIN hostname, and falls back to the default otherwise (custom enterprise endpoint hosts are not OAuth servers). Matching is by hostname across `http:`/`https:` schemes and any port, returning the canonical HTTPS host with the port stripped, because the settings dropdown replaces only the hostname of the stored endpoint — a scheme or port carried over from a custom gateway (e.g. `http://open.cherryin.ai/v1` or `https://open.cherryin.ai:8443/v1` after selecting `.ai` from an `http://` gateway) must still resolve to the official host the dropdown displays. The dropdown options, main-process allowlist, sign-in, token refresh, balance/profile, logout, top-up and token-page links, attribution text and href, onboarding, and billing host recognition all derive from this module or from the stored host, so they cannot drift apart again.

## Alternatives considered

Restricting the allowlist to exactly the UI list (`.net`/`.ai`) would silently break existing stored `.cc` configs. Keeping `.dev` authorized leaves an unoffered host that can drift again with no product path using it. Keeping `.ai` as the default contradicts the registry and SDK defaults that already treat `.net` as the primary endpoint. Reviving PR #17418's adaptive endpoint probing was rejected for this fix: automatic route selection is a separate feature, while #26842 is the narrower contract violation that every offered host must be executable and every executable host choice must be honored consistently.

## Consequences

Stored `.dev` endpoints are now rejected as unauthorized; this is intentional because `.dev` was never offered in the UI. Providers whose stored endpoint host is not allowlisted (custom or enterprise hosts) use the default host for OAuth-card operations instead of a hard-coded `.ai`. Switching the API host dropdown now applies to balance, sign-in, logout, and console links immediately, and an in-flight balance response from the previous host is dropped rather than overwriting the new host's result. Provider-registry marketing and documentation links that point at `.ai` are unchanged because they are not selected-host paths. The fix assumes refresh tokens are portable across the `.net`/`.ai` alias hosts; live-account verification of a sign-in followed by a host switch and forced refresh remains a QA follow-up. Concurrent refreshes started from the same refresh token (e.g. one per host after a switch) are serialized against the single persisted session in `OAuthRuntimeService`: a queued refresh reuses the rotated persisted token instead of spending the consumed starting token a second time, and only runs its own refresh when the predecessor failed.

## Verification

- Regression — `src/shared/utils/__tests__/cherryin.test.ts`: offered hosts are a subset of the allowlist, legacy `.cc` is allowed but not offered, `.dev` is rejected, the stored hostname is derived with endpoint paths stripped, stored ports and `http:` schemes on official hostnames canonicalize to the official HTTPS host, and missing/invalid/custom hosts fall back to the default.
- Regression — `src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.test.ts`: a queued different-host refresh reuses the rotated persisted session when the first refresh succeeds (starting token spent once), and runs its own refresh only after the first fails transiently.
- Regression — `src/main/services/oauth/runtime/__tests__/providerDefinitions.test.ts`: token exchange goes to `apiHost` when only `apiHost` is in context (the host-switch refresh path), and `.dev` or untrusted hosts are rejected before any browser flow.
- Regression — `src/main/services/oauth/__tests__/CherryInOAuthService.test.ts`: `getBalance` on `.net` routes balance and profile calls to `.net` and threads `.net` as the token-refresh context.
- Regression — `src/renderer/pages/settings/ProviderSettings/__tests__/CherryInOauth.test.tsx`: a stored `.ai` config drives balance and top-up calls, a mid-flight host switch ignores the stale response, and a config without stored endpoints uses the `.net` default.
- Live HTTP probes (2026-12-24): `open.cherryin.net` and `open.cherryin.cc` serve `/console/token` and `/console/topup` with 200 and `/api/v1/oauth/balance` with 401 unauthenticated, at parity with `.ai`. Live-account sign-in, host-switch, and forced-refresh verification is pending QA because no CherryIN credentials are available in the development environment.
