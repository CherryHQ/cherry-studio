# Agent Note: Surface CherryIN balance load failures instead of clearing the card

Status: implemented

English | [中文](2026-12-31-cherryin-balance-load-failure.zh.md)

## Problem

The CherryIN account card loads the balance once when the OAuth token is present. Any failure — an
expired refresh token, a network error, a server fault — was logged at warning level and the balance
was set to `null`, so the card silently showed no figure. Nothing told the user the load had failed
and nothing offered a retry; the balance only returned if a top-up window focus happened to trigger
another request.

## Decision

A failed balance request keeps the card in a visible failed state rather than a blank one:

- `balanceLoadError` records the failure. While it is set, the balance area renders the localized
  `settings.provider.oauth.balance_load_failed` text with a retry action instead of a figure, so a
  stale amount is never presented as the current balance.
- The last successful payload stays in component state. It is not rendered while the error is
  active; it is replaced as soon as a retry succeeds. Retention exists so the card's other fields
  (display name, email) survive a transient failure without a full re-render from empty state.
- Overlapping refreshes are serialized latest-wins through `balanceRequestIdRef`. A late failure
  from a superseded request cannot hide a newer success, and a superseded success cannot overwrite a
  newer result.
- Re-authorization clears the previous account's payload before anything else, because the runtime
  may already have persisted the new account's tokens. On a re-authorization failure the component
  reloads the balance for whichever account the runtime ended up on, instead of leaving the card
  blank until the next window focus.
- Retry is an explicit user action. No automatic retry loop was added; the existing top-up window
  focus refresh still runs.

## Alternatives considered

- **A toast on failure.** Rejected: transient, and it still leaves the card showing nothing. The
  inline state persists until the load succeeds.
- **Keep showing the last known figure with an error marker.** Rejected: a stale amount reads as the
  current balance. The error text replaces the value instead.
- **Automatic retry with backoff.** Rejected for this fix: it adds a second lifecycle to a card that
  already refreshes on top-up focus, and it hides the failure behind a spinner.
- **Clear the payload on failure as before and let the card go blank.** Rejected: that is the
  reported bug.

## Consequences

A failed load now occupies the balance value area, so the amount is not visible until a retry
succeeds. The signed-out branch still clears the card. A re-authorization failure can trigger one
extra balance request; if that request also fails, the card shows the retry state rather than a
blank card.

## Verification

- Regression — `ProviderSpecific/__tests__/CherryInOauth.test.tsx`: a failing request shows the
  `balance_load_failed` text plus a retry action, and the loaded figure is no longer rendered.
- Regression — same file: a failed retry keeps the error state; a later successful retry restores
  the figure.
- Regression — same file: a re-authorization failure after new tokens are persisted drops the
  previous account's figure and reloads the new account's balance.
- Regression — same file: a late failure from a superseded request does not hide a newer successful
  refresh.
- `scripts/i18n-check.ts` covers the new `settings.provider.oauth.balance_load_failed` key in every
  locale.
