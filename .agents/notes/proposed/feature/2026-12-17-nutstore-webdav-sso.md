# Agent Note: Nutstore WebDAV sign-in with PKCE

Status: proposed

English | [中文](2026-12-17-nutstore-webdav-sso.zh.md)

## Problem

Cherry Studio stores the `s` value returned by the legacy Nutstore sign-in and decrypts it when it needs WebDAV credentials. Nutstore's new service replaces that protocol. Existing accounts must authorize once through the new service to resume backups.

## Proposal

Use the WebDAV API from Nutstore's updated `sso-js` for the `cherrystudio` app. Pin the vendored input to a reviewable revision. Main creates a short-lived PKCE session before opening the browser, checks the Nutstore callback, and exchanges its token once. Main encrypts and stores the resulting WebDAV username and access token on the device. Checking the connection, managing folders and backups, and running automatic backups use those stored credentials.

Show existing users that they need to authorize again. Keep their backup folder, schedule, retention limit, and file options. Skip scheduled Nutstore backups until authorization succeeds, then resume the saved schedule. Signing out clears the stored credentials and any active sign-in.

## Alternatives considered

- Keep the old SDK for legacy sign-in. The service cutover removes the old protocol, so users would still need the new sign-in flow.
- Store the callback token for later use. The new flow exchanges it with its session verifier and returns the credentials that WebDAV needs on subsequent runs.

## Acceptance criteria

- AC1 — A valid callback for an active sign-in is exchanged once, and the WebDAV account is still connected after restart. Unrelated, late, and duplicate callbacks cannot change stored credentials. (verification: main-process tests and desktop sign-in)
- AC2 — A profile with an old `s` value prompts for authorization, preserves its folder and backup options, and skips scheduled Nutstore backups until the new account is connected. (verification: renderer and automatic backup tests)
- AC3 — After authorization, the user can check the connection, select a folder, back up and restore using the new credentials. Signing out clears the local credentials. (verification: main-process tests and desktop WebDAV check)

## Risks

- Coordinate the Cherry Studio release with Nutstore's production cutover. Confirm the registered `cherrystudio` callback and complete a real WebDAV backup before release.
- Local credential protection depends on the operating system. If protected storage is unavailable, report a sign-in failure and allow the user to retry.
