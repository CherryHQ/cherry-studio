# Agent Note: Matrix channel for self-hosted homeservers

Status: proposed

English | [中文](2026-12-10-matrix-channel.zh.md)

## Problem

Users who run a self-hosted Matrix homeserver, including teams that already bridge other networks into Matrix, cannot manage those conversations in Cherry Studio Channels and must keep a second client open. The reporter asks to “connect their own Matrix homeserver to the Channels section” by entering its URL, signing in with account credentials or an access token, and selecting or creating a room to send and receive messages. [Issue #27114](https://github.com/CherryHQ/cherry-studio/issues/27114)

## Proposal

Add Matrix as the ninth channel type, with **two-way text messaging in the first release**, as decided during product triage on 2026-12-10.

### Protocol and transport

Implement a Matrix Client-Server API v3 client in the main process using `electron.net.fetch`, with no Matrix SDK dependency. Require `/_matrix/client/versions` to advertise `v1.1` or later and reject `r0`-only servers. Accept `https:` and permit `http:` only when the normalized hostname is exactly `localhost`, `127.0.0.1`, or `[::1]`. Reject URLs with userinfo, query strings or fragments, preserve valid deployment path prefixes, reject redirects, and use standard TLS certificate validation.

### Authentication and credentials

Check OS secure storage before contacting the homeserver. For password login, check that `GET /_matrix/client/v3/login` advertises `m.login.password`, exchange the password once for a session (`ownedSession: true`), and discard the password immediately. Validate pasted access tokens via `/account/whoami` (`ownedSession: false`). Both paths use the authoritative Matrix `user_id`.

The main process encrypts the reusable access token with Electron `safeStorage` and atomically writes the sealed credential to `feature.agents.channels/matrix_cred_<channelId>.enc` with mode `0o600`. On load, match the sealed homeserver URL and user ID to the configured values. If `safeStorage` is unavailable or Linux selects `basic_text`, fail closed with an error, create no credential file, and preserve existing ciphertext. SQLite `agent_channel.config` accepts only `homeserver_url`, `user_id`, and `room_id`, including after a `configPatch` merge. Credentials cross IPC only as one-time login inputs.

Reauthenticating with the same homeserver and user preserves the room binding and enabled state, then reconciles the runtime. Changing either identifier atomically clears the prior `room_id` and sets `isActive: false`. Disabling retains the credential. Deleting through `channel.delete` stops the runtime, attempts bounded logout only for an owned session, and removes the credential file even if the server is offline or the file cannot be decrypted.

### Room binding and eligibility

Each Matrix channel binds one explicit `room_id`. Without a binding it has zero destinations and cannot be enabled. The Matrix-specific IPC routes are `channel.matrix.login`, `channel.matrix.list_rooms`, and `channel.matrix.create_room`. Users select from joined rooms or create a private room. The main process verifies that a created room is joined and unencrypted before returning it for binding through the existing `channel.update` `configPatch`. The room picker disables encrypted rooms and offers no manual room ID entry. In the Agent creation wizard, the draft stays disabled and prompts the user to save the Agent before logging in.

Use `m.room.encryption` with `state_key === ''` to enforce eligibility during room selection, creation, startup, and ongoing sync. Check both `state.events` and `timeline.events` in the bound joined room. During incremental sync, also check `rooms.leave[roomId]` and the channel user's `m.room.member` state for loss of joined membership. When sync reports encryption or loss of membership, mark the room ineligible before dispatching events from that batch, clear notification destinations, stop polling, and report the channel disconnected. Reject every outbound send unless the bound room is eligible and the destination matches its ID. This blocks both Agent replies and scheduled notifications.

### Runtime and error reporting

Use the existing `ChannelAdapter` and `ChannelRuntime` lifecycle. Inherit the default `checkReady()` so startup failures reach the runtime's 1-to-60-second retry policy. The initial `/sync` checks room eligibility and saves `next_batch` while discarding history. A single cancellable incremental poll advances the in-memory cursor only after processing the full batch. Transient network failures, timeouts, 5xx responses, and 429s back off within the adapter while preserving the last successful `next_batch`. A 401, `M_UNKNOWN_TOKEN`, or `M_USER_DEACTIVATED` stops polling and prompts reauthentication. System resume refreshes the long poll within the same loop. Disconnect cancels polling and backoff and waits for the loop to exit.

Process new nonblank `m.text` messages from the bound room and filter self-echoes, edits, and duplicate event IDs. Send final plain-text output in `splitMessage(text, 16000)` chunks, reusing the same transaction ID and body on a retry of each chunk. For 429 responses prefer HTTP `Retry-After`, fall back to `retry_after_ms`, and cap the delay at 10 seconds. Typing indicators are a no-op. The settings dialog displays localized setup and runtime errors inline with `role="alert"`. Main-process error keys are static i18next literals and the renderer displays the resulting messages.

### Non-goals

End-to-end encryption (E2EE), federation administration, bridges and webhooks, `r0`, SSO/OIDC, media and files, rich text, streaming edits, offline backfill, multi-room management, invitation management, and writing credentials through LLM tools.

## Alternatives considered

- **Adopt `matrix-js-sdk` or `matrix-bot-sdk`.** The release needs a small v3 surface, and integrating an SDK's transport and storage with Electron would add dependency and integration work.
- **Store the token in plaintext in `agent_channel.config` as other channels do.** The Matrix token is reusable, and public channel configuration would expose it through SQLite and DataApi.
- **Use a generic webhook or bridge as an interim solution, as the reporter suggested.** The product decision calls for direct homeserver setup and two-way messaging in the first release.
- **Start with read-only room monitoring, as the reporter suggested.** The product decision requires replies to reach the room in the first release.

## Acceptance criteria

Verification owners below are module responsibilities. Evidence is pending until the implementation layer runs the listed checks.

- AC1 — `Settings → Channels → Add` and the empty-state entry, Agent details, and Agent creation wizard each show `Matrix` exactly once after the eight existing platforms. Selecting it creates a disabled Matrix channel (`isActive: false`) and opens its configuration dialog. A Matrix draft in the Agent creation wizard stays disabled, its toggle is unavailable, and it prompts the user to save the Agent before logging in. (verification: renderer unit tests `ChannelsSettings.test.tsx`, `AgentProfilePane.test.tsx`, and `MatrixForm.test.tsx`, plus baseline and candidate menu screenshots from Electron, owner: Channels and Agent setup UI)
- AC2 — On a self-hosted homeserver compliant with CS API v3, both account/password login (`m.login.password`) and an independently pasted access token (`/account/whoami`) resolve the authoritative Matrix `user_id`. When OS secure storage is available, a configured channel decrypts its credentials and reconnects automatically after Cherry Studio restarts without re-entering the password or token. (verification: main-process unit tests `MatrixClient.test.ts` and `MatrixCredentialStore.test.ts`, plus Electron connected to local Synapse for both password and token paths and a same-profile restart, owner: Matrix authentication and credential storage)
- AC3 — In the settings dialog, a user can select a joined **unencrypted** room or create a private room and confirm it is unencrypted before binding it to the channel. When another account sends a new text message in the bound room, the Agent produces exactly one reply and delivers it to that room. Other joined rooms, encrypted rooms, self-echoes, edit events (`m.replace`), `m.notice`, duplicate `event_id` values, and pre-connection history trigger no Agent turns. If the room becomes encrypted or the account loses membership during operation, delivery stops, including scheduled notifications. (verification: main-process unit tests `MatrixAdapter.test.ts` and `MatrixClient.test.ts`, renderer unit test `MatrixForm.test.tsx`, and a live two-account Electron–Synapse two-way round trip with negative controls, owner: Matrix adapter and channel setup UI)
- AC4 — Invalid homeserver URLs (including non-loopback `http://`, userinfo, or missing schemes), incorrect or invalidated credentials, unreachable homeservers or TLS failures, unsupported CS v3 or password login flows, encrypted rooms, and unavailable OS secure storage each produce a distinguishable, actionable, localized inline error (`role="alert"`) in the channel settings dialog. After correcting the input, the user can retry successfully on the same channel. (verification: main-process unit tests `MatrixClient.test.ts` and `channel.test.ts`, renderer unit test `MatrixForm.test.tsx`, and Electron screenshots of negative controls, owner: Matrix client, channel IPC, and setup UI)
- AC5 — The eight existing channels (`wechat`, `feishu`, `wecom`, `dingtalk`, `qq`, `telegram`, `discord`, and `slack`) retain menu order, saved configuration interpretation, form behavior, QR and registration activation flows, adapter dispatch, and message sending and receiving. Matrix-specific restrictions apply only to Matrix. (verification: all eight existing adapter unit test suites, plus `AgentChannelService.test.ts`, `ChannelsSettings.test.tsx`, and `AgentProfilePane.test.tsx`, owner: Channel adapters, service, and setup UI)
- AC6 — The password is used once to obtain a session, discarded immediately, and never persisted. Reusable access tokens are written atomically to a `0o600` credential file only after encryption with Electron `safeStorage`. Passwords and tokens do not appear in SQLite `agent_channel.config`, DataApi or IPC responses, channel logs, application logs, or verification artifacts. Unavailable `safeStorage` or Linux `basic_text` causes a fail-closed error, creates neither plaintext nor a new credential file, and leaves existing ciphertext intact. (verification: main-process unit tests `MatrixCredentialStore.test.ts`, `AgentChannelService.test.ts`, and `channel.test.ts`, plus SQLite inspection, file permission checks, and an `rg` secret scan in an isolated profile in Electron, owner: Matrix credential storage, channel service, and IPC)
- AC7 — All new user-facing text uses i18next and is translated in every locale, including `tr-tr`, across `src/main/i18n/locales/*.json` (18 files) and `src/renderer/i18n/locales/*.json` (18 files), with no dynamic main-process keys, redundant duplication across catalogs, or untranslated placeholders. (verification: `pnpm i18n:check`, `pnpm i18n:unused:check` as needed, and a live Electron screenshot of the Matrix configuration dialog in `tr-tr`, owner: Main and renderer localization)

## Risks

- The reporter's homeserver version, reverse proxy setup, private CA, password login policy, and default encryption policy are unknown. Implementation QA will use local Synapse for the supported flows. The reporter or QA can verify the actual deployment.
- Older homeservers that only expose `r0` are incompatible with the v3-only client.
- Linux systems without a usable desktop keyring may be unable to use Matrix because credential storage fails closed. Unit tests cover the deterministic `basic_text` rejection. Native Linux keyring round-trip and restart checks depend on the Linux VM being ready.
- The first release cannot serve encrypted rooms, deliver media, or backfill messages missed while offline.
- Packaged size impact and CI duration have yet to be measured. Measure them after the implementation is available.
