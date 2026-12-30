# Agent Note: Sign in to Cherry Cloud through accounts-portal

Status: implemented

English | [中文](2026-12-09-cherry-cloud-accounts-portal-sign-in.zh.md)

## Problem

Desktop sign-in created a desktop authorization on the Cloud API of a region chosen before the browser opened, and the browser signed in on Cloud's own page. The person could not change region on the login page, and the desktop kept its own region lookup and sign-in protocol beside accounts-portal, which provides Cherry account sign-in and region selection through `@cherryinternal/accounts-portal`.

## Decision

- **Region lookup.** `portalSignIn.ts` creates one `createCherryAccount` sign-in per login with the `community_desktop` client. The SDK asks Config Service for the registration: the official service, or `MAIN_VITE_CHERRY_CONFIG_ORIGIN` when set. A Config Service that cannot be reached, refuses the request or has no region for the app ends the login as "login service unavailable".
- **Region switch.** When Config Service names another region, the hosted login page offers to continue there; the desktop does not choose for the person. The desktop does not force a new login: a browser already signed in at accounts-portal only confirms the account or switches to another one, and never finishes a desktop sign-in without that click.
- **Loopback callback.** The registered redirect must be `http://127.0.0.1/cloud-auth/callback`; the desktop fills in the port of its loopback receiver and refuses any other registration. The SDK checks the OIDC state, and a callback that belongs to another sign-in leaves the current one pending. The browser has ten minutes to finish.
- **Exchange.** After the callback, the desktop reads the Cloud API origin of the signed-in region and sends the identity tokens only to a trusted origin: an official one, one from `MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS`, or exactly `MAIN_VITE_CHERRY_CLOUD_API_ORIGIN` when that is set. `enterCloud` posts them with the device public key, machine code, platform and client version to `POST /accounts-portal/v1/enter`. The response has the same token set and account snapshot as the previous exchange, so session storage, refresh and the device signature are unchanged. Identity tokens stay in memory for one sign-in and are discarded after the exchange.
- **Timeouts.** Every request the SDK makes through the desktop is bounded at 30 seconds and still honours the SDK's own cancellation; the Config Service lookup keeps the SDK's shorter limit.
- **Completion page.** The loopback receiver redirects the browser to `/login/complete` on the signed-in region's Cloud origin, or on the device region's origin until the region is known. A success adds `profile=<account ID>` to the fragment so the page can open the account center; failure and invalid results carry no profile. The deeplink back to the desktop is unchanged; see [the return-to-desktop note](../../archived/feature/2026-12-01-cherry-cloud-login-return-deeplink.md).
- **Account center.** The account page opens `/account/login?profile=<account ID>&return_to=/account/plans` on the session origin. The browser holds no Cloud web session after an accounts-portal sign-in, so Cloud enters the account center through accounts-portal.
- **Build variables.** `MAIN_VITE_CHERRY_CONFIG_ORIGIN` and `MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS` (`cn=<origin>,global=<origin>`, both regions required) are build-time development overrides; unset, the official values apply.
- **Removed.** The desktop authorization client (`/api/v1/desktop/authorizations` and its exchange), `DesktopRegionService.resolveLoginEdition` and the PKCE helpers they used.

## Alternatives considered

- **Keep the desktop authorization and add a region switch to Cloud's sign-in page.** This duplicates the region selection accounts-portal already provides.
- **Persist the accounts-portal sign-in for silent re-entry.** This keeps identity tokens on disk, while the Cloud session already refreshes on its own.
- **Check the origin returned by the entry.** By then the identity tokens have already reached that origin.
- **Open `/account/plans` directly.** The browser has no Cloud web session after an accounts-portal sign-in, so Cloud would ask the person to sign in again.

## Consequences

- Sign-in needs Config Service, accounts-portal and the region's Cloud API. The desktop passes no fallback registration and keeps no earlier Config Service answer, so a Config Service outage blocks sign-in with "login service unavailable".
- Cloud's entry endpoint refuses a disabled account with `400 AUTHORIZATION_INVALID`, so the desktop shows the generic "sign-in didn't finish" notice, which mentions a possible suspension, instead of the disabled-account notice.
- Entry refusals other than `CLIENT_UPGRADE_REQUIRED`, `AUTHORIZATION_INVALID` and server errors end the sign-in as a generic failure without a dedicated message.
- Cancelling during the exchange does not abort an entry request already sent; its late result is discarded and installs no session.
- With `MAIN_VITE_CHERRY_CLOUD_API_ORIGIN` set, only that origin is trusted, so a development build also needs `MAIN_VITE_CHERRY_CONFIG_ORIGIN` pointing at a Config Service that names it. A malformed `MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS` stops the main process at startup.
- Stored sessions keep their format, so existing sign-ins survive the upgrade.
- The Cloud web pages of both regions must accept `profile` on `/login/complete` and `/account/login`.

## Verification

- AC1 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/portalSignIn.test.ts`: only the loopback IP literal and callback path are accepted as the registered redirect, the login port is filled in, and every request is bounded at 30 seconds while staying cancellable.
- AC2 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`: sign-in enters the region the browser returned from, refuses an untrusted region before sending the identity tokens, keeps a sign-in pending after a callback for another sign-in, and maps Config Service and Cloud refusals to the existing login outcomes.
- AC3 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/CherryCloudLoopbackCallback.test.ts`: the completion page follows the signed-in region and carries `profile` only after a successful sign-in.
- AC4 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`: the account page opens `/account/login?profile=<account ID>&return_to=/account/plans` for the current account.
- AC5 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/cloudOrigin.test.ts`: `MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS` replaces the trusted origins and must name both regions.
