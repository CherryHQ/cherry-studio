# Agent Note: Return to the desktop after Cherry AI sign-in

Status: implemented

English | [中文](2026-12-01-cherry-cloud-login-return-deeplink.zh.md)

## Problem

Cherry AI sign-in opens the system browser. The loopback callback completes the exchange, and the browser then lands on the web `/login/complete` page. Main calls `showMainWindow()`, but the operating system usually leaves the browser in front, so users stay on the web page and have to find the client themselves.

## Decision

- On `desktop_result=success`, the web `/login/complete` page opens `cherrystudio://cherry-cloud/login-complete` and also shows an "Open Cherry Studio" button. The China and global sites each decide when to ship this, and the client handles both regions the same way.
- In `ProtocolService`, a dedicated `cherry-cloud` case answers `/login-complete` only by showing the main window. Other paths are dropped, and the URL is never broadcast to renderers.
- The URL carries no credentials. The loopback callback remains the only channel for the authorization exchange.

## Alternatives considered

- **Have the loopback callback 303-redirect straight to the deeplink.** This needs no web change, but the browser shows a blank tab and an "Open Cherry Studio?" prompt instead of the success page.
- **Return the handoff code through the deeplink instead of loopback.** Rejected: any app can register a custom scheme and intercept the code. This reverses the move to loopback that CherryIN OAuth made in #20280.

## Consequences

The client change does nothing until the web page fires the deeplink. An older client sends the unknown `cherry-cloud` host to the renderer broadcast; that URL carries no credentials, and macOS still activates the app.

## Verification

- Regression — `pnpm test:main src/main/services/protocol/__tests__/ProtocolService.test.ts`: `cherry-cloud/login-complete` shows the main window without a renderer broadcast, and other `cherry-cloud` paths neither show the window nor broadcast.
