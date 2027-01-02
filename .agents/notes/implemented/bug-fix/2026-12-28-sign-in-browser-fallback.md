# Agent Note: Keep a browser sign-in alive when the browser cannot be opened

Status: implemented

English | [中文](2026-12-28-sign-in-browser-fallback.zh.md)

## Problem

Cherry account, CherryIN, Codex and Grok sign in through the system browser. On a system without a default browser, opening it fails. The sign-in was then torn down and the user saw only "Sign-in failed. Please retry.", with no link to open anywhere else, so retrying could never succeed.

## Decision

Opening the browser is best effort. A failed open leaves the sign-in waiting for its loopback callback until it completes, is cancelled or expires. `CherryCloudService` reports the failure as `browserOpenFailed: true` on the `authorizing` status. `OAuthRuntimeService` sends `oauth.sign_in.browser_open_failed` to every window that registered a request for the sign-in and repeats it for windows that register later.

The sign-in link never leaves the main process. Windows ask Main to copy it to the clipboard or to open the browser again (`cherry_cloud.login.copy_link`, `cherry_cloud.login.reopen_browser`, `oauth.sign_in.copy_link`, `oauth.sign_in.reopen_browser`). The OAuth routes act only for a request id the calling window registered. Outside a waiting sign-in every route answers `inactive`.

One renderer component, `BrowserSignInFallback`, serves all four flows. It shows a "Browser didn't open?" row for as long as a sign-in waits, and it states the reason with both actions already visible once an open has failed. A Cherry account sign-in started where no login panel is on screen reports the failure in a toast with the same two actions.

## Alternatives considered

Showing the link in the window lets the user select it by hand, but it puts a one-time authorization URL into renderer state, DOM snapshots and logs. Copying through Main keeps it in one process.

Showing the fallback only after a reported failure misses browsers that fail without an error, such as a broken handler that exits successfully. The row therefore stays for the whole wait.

A device-code flow would remove the dependency on a local browser, but none of the four authorization servers offers one to this client.

## Consequences

A sign-in whose browser never opens now lasts until the user cancels it or it times out, instead of failing at once. Callers that treated the old immediate rejection as the failure signal must read `browserOpenFailed` or the event.

The copied link completes the sign-in only from a browser on the same computer, because the redirect is a loopback address. The interface text says so.

The clipboard holds the authorization URL until the user copies something else. The URL is single use and bound to the PKCE verifier or portal state held in Main.

## Verification

- Regression — `pnpm test:main src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`: a Cherry account sign-in whose browser cannot be opened stays `authorizing` with `browserOpenFailed`, still signs in on a later callback, still expires and cancels, and copies or reopens its link only while it waits.
- Regression — `pnpm test:main src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.test.ts src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.integration.test.ts`: a provider sign-in survives a failed browser open, notifies observing and late windows, refuses another window's request id, and completes through the real callback server.
- Regression — `pnpm test:renderer src/renderer/components/__tests__/BrowserSignInFallback.test.tsx src/renderer/windows/main/hooks/__tests__/useCherryCloudBrowserOpenFailedNotice.test.tsx`: the row is reachable while a sign-in waits, the failed state shows both actions, and the toast appears only when no login panel is on screen.
- Regression — `pnpm test:renderer src/renderer/pages/settings/__tests__/SubscriptionSettings.test.tsx src/renderer/pages/settings/ProviderSettings/ProviderSpecific/__tests__/LoginOauthPanel.test.tsx src/renderer/pages/settings/ProviderSettings/__tests__/CherryInOauth.test.tsx src/renderer/windows/main/onboarding/__tests__/OnboardingPage.test.tsx src/renderer/components/__tests__/UserAccountPanel.test.tsx`: each login entry offers the link while it waits and addresses the request it started.
