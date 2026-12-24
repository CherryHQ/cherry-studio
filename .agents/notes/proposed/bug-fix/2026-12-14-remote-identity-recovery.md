# Agent Note: Recover an unreadable desktop pairing identity

Status: proposed

English | [中文](2026-12-14-remote-identity-recovery.zh.md)

## Problem

In [#27460](https://github.com/CherryHQ/cherry-studio/issues/27460), Windows could initialize `safeStorage` but could not decrypt `Runtime/remote-identity.enc`. [#22779](https://github.com/CherryHQ/cherry-studio/issues/22779) reports a similar symptom after a portable move. The first report does not establish why decryption failed. Recovery must work without knowing whether a move, a key change or damaged data caused it. The separate Cloud model sync error remains outside this proposal.

[RemoteAccessService](../../../../src/main/services/remoteAccess/RemoteAccessService.ts) needs the same Ed25519 identity to advertise over LAN, derive the Relay host key and create an invitation. When loading fails, Relay never requests a grant. Refreshing the QR code retries the same read. Revoking a phone removes its authorization and leaves the desktop key untouched. [Mobile repair](https://github.com/CherryHQ/cherry-studio-app/blob/8fef7a97f02d8056cc56efe4213bab82018410f3/src/backend/services/desktopConnections/DesktopConnectionRuntime.ts#L115-L169) also rejects a different desktop identity before sending a claim.

## Proposal

### Retry first. Require confirmation to change identity.

Keep the [existing storage policy](../../implemented/bug-fix/2026-11-07-remote-identity-keystore.md) during normal loads. A dedicated identity component under `RemoteAccessService` owns file access and serializes load, retry and reset for the active profile. The service owns connections and publishes identity status separately from discovery and Relay status. Device Connections reads that status even with both transports offline. Only local settings can invoke retry or confirmed reset through IpcApi. A network request can never initiate a reset.

| Observation | Action |
| --- | --- |
| No identity file, no active Noise grant and no pending reset | Follow first-use creation policy. |
| Only a valid plaintext identity exists | Load it without probing the key store. |
| Key store unavailable, temporary provider error, denied file access or unknown I/O failure | Keep all files and grants. Offer retry only. |
| Sealed file fails decryption, decoded key is invalid, or both files are missing with active Noise grants | Preserve the evidence. Offer retry and a confirmed reset when protected storage is usable. Never substitute a sibling plaintext key for a failed sealed key. |
| Original key loads on retry | Keep every grant. Resume enabled transports and clear the warning. |
| A reset has already committed to disk | Finish the same reset before accepting connections. Never generate another key on retry. |

Show a persistent notice in Device Connections even before onboarding completes. Explain that the desktop identity cannot be read. Offer **Retry** and, when eligible, **Reset desktop identity**. The confirmation counts devices with at least one active grant and explains that every phone must add this desktop again. Chats, Agent sessions, provider settings, Cloud sign-in and Relay preferences stay intact. Cancelling changes nothing. No timeout, failure count or empty device list authorizes overwriting existing key material.

### Reset as one recoverable operation

1. Acquire exclusive ownership for this profile. Block new handshakes, approvals and invitations. Recheck the confirmed file snapshot, pairing set and key store under the lock. If the key now reads, resume with it. If the input changed, refresh the notice and require a new decision. Ignore late results from the previous connection generation.
2. Stop discovery and Relay, close direct, Relay and P2P streams, and clear claims, invitations and tokens. Stage an encrypted replacement beside the live file. Read it back, decrypt it and compare its derived public identity. Keep at most one private backup of the old ciphertext per profile. Never add a plaintext backup. If preparation fails, discard the candidate, leave the live files and durable grants untouched and allow retry.
3. Durably publish a profile-local reset journal with the expected new public identity and fixed staging locations before changing grants. This is the commit point. Check the journal before ordinary identity loading on every start. In one synchronous `withWriteTx`, have `ApiGatewayPairedDeviceService` clear both grant IDs for Noise peers. Exclude these revoked entries from active pairings and notify DataApi subscribers. Preserve legacy rows and [command receipts](../../../../src/main/data/db/schemas/remoteCommand.ts) that deleting device rows would cascade away. Fresh approval creates fresh grant IDs.
4. SQLite uses WAL with `synchronous=NORMAL`, so a power loss can roll back a committed revocation. Require a completed WAL checkpoint after the transaction, even when a retry updates zero rows. If the checkpoint is busy, incomplete or fails, retain the journal and staged key, refuse remote connections and allow retry. Only after revocation is durable, atomically publish the staged identity, retire any obsolete plaintext copy, verify the live identity and remove the journal durably. On interruption, repeat revocation and finish publishing the same staged or already published key. If neither matches, keep remote access closed and report recovery failure. Local chat stays available. Never reactivate old grants from a backup.
5. Reload the identity, republish LAN discovery and reconnect Relay using current settings. Only expose a fresh QR code for a ready route after the user requests pairing. A subsequent network or entitlement failure retains its own status and cannot trigger another reset.

Successful retry preserves the original desktop identity. After replacement, direct existing mobile versions to **Add desktop** and scan a new code. The old entry remains untrusted for the new key. A separate mobile change can offer **Add as new desktop** on `identity-mismatch`, start a fresh claim without `connectionId` and keep the previous entry until the user removes it. Never transfer permissions by machine name, IP address or Cloud account.

### Reference implementations and scope

[DS Harness Remote](https://github.com/liguobao/ds-harness-remote/blob/266583c2c0d40cf26b303ad27ff0345630802d70/packages/plugin/src/identity-store.ts#L249-L275) checks the authorization generation and device ID under lock before clearing credentials and peers and replacing the identity. Its [pairing session](https://github.com/liguobao/ds-harness-remote/blob/266583c2c0d40cf26b303ad27ff0345630802d70/packages/plugin/src/host-pairing.ts#L114-L120) checks the generation again before saving. Cherry must guard both user confirmation and late asynchronous results.

[Cindy](https://github.com/makecindy/cindy/blob/f1c3078470f9a3b2f9521f20973146810d854def/apps/desktop/src/main/device-link/agentNetOfficial.ts#L131-L157) rechecks unreadable credentials under a lock before backing them up. [Orca](https://github.com/stablyai/orca/blob/fc5f4019882417156834a15ad3826e04d460c46e/src/main/runtime/host-instance-identity.ts#L119-L261) stages identity and authorization changes for restart recovery. Cherry must coordinate a file and SQLite. Keep Noise, the QR schema and official Relay admission unchanged. LAN and self-hosted Relay remain independent of Cloud.

## Alternatives considered

Automatic rotation on decryption failure can strand phones after a transient fault. A successful round trip with a new key only proves that current storage works. Direct Windows DPAPI could reduce dependence on Chromium state but cannot recover an already unreadable key. Account-based re-enrollment like [T3 Connect](https://github.com/pingdotgg/t3code/blob/9bfa86e7d8d9e07893a865b1ef6b2d0ef9ddd53f/docs/user/remote-access.md) or [gateway token replacement](https://github.com/JochenYang/dsh-remote/blob/56afe3f78390c41d37f55a62e4068b8a4b22e44f/relay-server/src/store.ts#L199-L220) would change who can authorize a desktop identity.

## Acceptance criteria

- AC1 — A sealed key that fails decryption produces an identity warning before any Relay grant request. Refreshing the QR code, cancelling or restarting preserves files and grants. A working plaintext profile still loads without a key-store prompt. (verification: integration, Desktop remote access)
- AC2 — A locked store or file access error allows only retry. A recovered original key restores enabled routes with the same identity and grants. A stale confirmation cannot replace it. (verification: Electron, Desktop remote access)
- AC3 — A missing key with active grants or an invalid key requires explicit confirmation, even with no ready route. An unreadable sealed key with zero grants and a valid plaintext sibling never rotates or falls back silently. The notice and count are visible during onboarding. Concurrent confirmations produce at most one replacement. (verification: renderer and integration, Desktop settings)
- AC4 — Inject failure during staging, backup, journal publication, SQLite commit, WAL checkpoint, file replacement and journal cleanup. Pin a reader during checkpoint and confirm that even a zero-row retry cannot publish the key or remove the journal. Releasing the reader must allow the same replacement to finish. After restart only the original state or the verified replacement with revoked grants can serve traffic. Unresolved operations stay blocked. (verification: filesystem and migrated SQLite fault injection, Desktop data)
- AC5 — Old streams, claims, tokens and grants cannot regain access. Command receipts and unrelated data survive. The same phone needs fresh approval and receives new grants. (verification: integration, Desktop remote access)
- AC6 — In an isolated Windows profile, verify a real encrypted identity across a restart, induce decryption failure and complete reset. Verify LAN and self-hosted Relay signed out and official Relay with an eligible account. Report real and simulated admission separately. (verification: Windows Electron and device, Desktop connectivity)
- AC7 — An existing mobile client rejects a changed identity during repair and completes a new pairing through its add flow. Same-identity repair still works. (verification: device, Desktop and Mobile maintainers)

## Risks

A reset sacrifices pairing continuity. A backup can help recover a key only if its original protector becomes available again. Keep the recovery action out of routine QR refresh and never expose keys, ciphertext, invitation secrets or raw errors through diagnostics. Protect the journal against path substitution and refuse concurrent writers. An older desktop may ignore a pending journal, so recovery must finish before downgrade. A mobile shortcut can ship independently of desktop recovery.
