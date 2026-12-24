# Agent Note: Encrypt stored credentials with a local vault

Status: implemented

English | [中文](2026-12-24-vault-encrypted-storage.zh.md)

## Problem

SQLite stores credentials for providers, MCP servers, preferences, agent channels, and plugins. A database copy or backup can expose those credentials. Routine settings reads also carry some credentials into the renderer, where ordinary display and editing do not require their values.

## Decision

Move the five credential domains into a local vault in one database transaction. Store opaque references in the business rows and use AES-256-GCM with a fresh data key per secret. Bind ciphertext and its wrapped data key to the secret's address, schema, and version. Check the vault master key against a stored fingerprint before use. Preserve existing rows and fail closed if the vault metadata is missing but vault data or references remain.

Use the OS key store for automatic unlock where supported. On Linux, reject weak key-store backends and ciphertext formats. Add optional scrypt-protected passphrase and recovery-code slots for restore on another device. Allow passphrase initialization for a new vault without a usable OS key store. On another device, a valid recovery credential unlocks the vault even if binding it to the new OS key store fails. A new backup is necessary after recovery protection changes.

Keep plaintext within the main process for routine operations. Return masked projections to the renderer. Permit explicit viewing or copying of one eligible credential at a time. Plugin secrets and provider OAuth tokens always stay in the main process. Editing distinguishes keeping, replacing, and deleting a secret. Security settings show protection status and cross-device recovery controls. If the vault is locked, pause tasks that need its credentials and resume them after unlock. A confirmed reset clears vault data and dependent references in one transaction.

### Key hierarchy and storage

The vault uses three layers built on mature platform primitives: Electron `safeStorage` (Chromium `OSCrypt` backed by macOS Keychain, Windows DPAPI, and Linux Secret Service or KWallet) and Node.js `node:crypto` (OpenSSL `AES-256-GCM`, `scrypt`, and `HMAC-SHA256`), with no third-party cryptography libraries or new native modules.

```text
Plaintext secret (provider API key, MCP env/headers, backup/integration token, channel secret, plugin secret)
  |  AES-256-GCM (12B random IV, 16B auth tag, deterministic AAD) with per-secret 32B random DEK
  v
vault_secret (ciphertext + 60B wrapped_dek + non-secret masked_hint / display_name)
  ^  AES-256-GCM wraps each DEK; plaintext DEK is zeroed in memory after use
  |
VMK (32B random Vault Master Key; memory-only in main process, zeroed on stop)
  ^  Unwrapped by any active slot in vault_key_slot (all slots wrap the same VMK)
  |-- os-keychain   (default, automatic): sealed with Electron safeStorage
  |-- passphrase    (optional, portable): wrapped with scrypt(N=131072, r=8, p=1, keylen=32, maxmem=256MB)
  +-- recovery-code (optional, portable): 24 random bytes (192 bits of entropy, 32 Base64URL characters) wrapped with the same fixed scrypt parameters
```

- **Business rows**: replace plaintext secrets with opaque references (`__cherry_vault_v1__:<partition>/<encoded-key>`) so SQLite business tables hold no raw keys.
- **`vault_secret`**: stores encrypted payloads, wrapped data keys, and non-secret display metadata (`masked_hint`, `display_name`) for zero-decryption list queries.
- **`vault_key_slot`**: stores wrapped copies of the same `VMK` per slot kind (`os-keychain`, `passphrase`, `recovery-code`). The `VMK` never touches disk in plaintext.
- **`app_state['vault:meta']`**: stores `HMAC-SHA256(VMK, 'cherry-vault-vmk:v1')` to verify every unwrapped `VMK` without allowing `VMK` reconstruction, plus the one-time migration marker.

### Recovery when a key is forgotten

The vault never locks the user out of non-secret app data such as chats, topics, assistants, or knowledge bases.

| Scenario | Decryptable | Recovery path |
| --- | --- | --- |
| Same device, recovery passphrase forgotten | Yes | The `os-keychain` slot unlocks the `VMK` automatically; changing the passphrase requires the current one. With a verified OS slot, remove the old passphrase and set a new one. An unlocked vault can also generate a new recovery code. |
| New device or OS reinstall, recovery passphrase forgotten | Only with recovery code | Enter the recovery code (shown once at creation, reusable for matching backups) to unwrap the `VMK` and attempt to bind the new OS key store. Without a recovery slot or code, ciphertext is cryptographically unrecoverable. |
| All unlock methods lost | No | Run a confirmed vault reset in Security settings. One transaction clears `vault_*` and dependent business references, then the service initializes the vault again. Chats, knowledge bases, and general settings remain intact; users re-enter API keys. |

### Security model and boundaries

- **Authenticated encryption and tamper resistance**: each secret uses a fresh 32-byte DEK, 12-byte random IV, and AES-256-GCM with deterministic AAD (`v`, `partition`, `secretKey`, `schemaType`, `version`). Moving ciphertext across rows or partitions fails authentication. Passphrase and recovery-code slots enforce fixed v1 `scrypt` parameters (`N=131072, r=8, p=1, maxmem=256MB`) in code rather than reading parameters from the database.
- **Process boundary and least privilege**: `VMK` and decryption stay inside the Electron main process and `VMK` is zeroed on shutdown. List queries, write responses, preference broadcasts, renderer caches, and logs carry only masked metadata. Explicit single-secret reveal (`vault.secret.reveal`) enforces a server-side allowlist that permanently blocks `plugins` and `provider.oauth`; write paths reject `vaultRef` values owned by another entity or field.
- **Backup and cross-device safety**: after migration, the vault payloads in WebDAV, S3 and Nutstore backups remain encrypted. This does not encrypt the rest of the archive. Backup connection tests reuse a saved credential only when the target host/endpoint and account match the saved configuration.
- **Fail-closed key-store integrity**: missing `vault:meta` with remaining slots, secrets, or references locks the vault instead of generating a new `VMK`. On Linux, the key store rejects `basic_text` and enforces the `v11` ciphertext prefix to block Chromium's hardcoded `v10` fallback; environments without a secure OS key store refuse plaintext fallback and require passphrase initialization.
- **Threat-model boundary**: this design protects against leaked cloud backups, shared or exfiltrated SQLite files, unauthorized local file scans without key-store access, and renderer/cache/log exposure. It does not defend against same-user local malware that already holds OS key-store access or injects into main-process memory; an interactive app lock or biometric gate is left to future work.

VaultService in `src/main/data/vault` coordinates migration and reset. Each table owner updates its rows in the same transaction. Reset preserves ordinary fields in mixed preferences. Main resolves stored keys for health checks and DeepSeek search synchronization. Remote backups wait for unlock, including first-time initialization. The renderer uses `useVaultSecretReveal` to display a saved value without changing the draft.

## Alternatives considered

| Approach | Typical users | Tradeoffs for v1 |
| --- | --- | --- |
| Electron `safeStorage` + SQLite envelope encryption with multi-slot `VMK` (chosen) | VS Code, Cursor, Postman | Aligns with the standard Electron `SecretStorage` pattern, adds zero native dependencies, and extends it with portable `scrypt` recovery slots for offline cross-device backups. |
| Full-database encryption (`SQLCipher`) | Signal Desktop, Joplin | Protects chat contents as well, but replaces the `better-sqlite3` native build and ABI chain, still requires OS key storage for the DB key, and risks locking all chat history if the key store fails. |
| One OS keychain item per secret (`keytar`, `@napi-rs/keyring`) | Legacy Electron apps | `keytar` is archived, Windows Credential Manager enforces a 2560-byte entry limit (breaking Vertex GCP JSON), macOS triggers repeated keychain prompts on updates, and entries do not travel with backups. |
| External secret managers (1Password, Bitwarden, OpenBao) | Enterprise or power users | Unsuitable as a default for community desktop users without external infrastructure; better suited as an optional future backend. |

- OS key-store-only protection simplifies local unlock and leaves a backup dependent on its original device.
- Custom named secrets and shell injection expand the use cases and need separate authorization and runtime designs. This version covers existing SQLite credential fields.

## Consequences

- Existing database copies and backups can still contain plaintext credentials. Backups without a usable recovery slot require the original OS key store.
- An unavailable OS key store requires the user to set a passphrase before writing credentials. Losing all applicable unlock methods requires a reset, which deletes protected credentials.
- The migration covers SQLite credential fields. Chat contents and separate configuration files can still contain secrets.

## Verification

- AC1 — VaultService and domain service tests used real SQLite to check migration, idempotence, credential writes and rollback.
- AC2 — IPC and PreferenceService tests checked the reveal allowlist, cross-field reference rejection and masked cache updates. VaultSecretInput tests checked blank edits, replacement, clearing and explicit reveal.
- AC3 — Automatic backup tests checked that remote jobs pause while locked or unavailable and resume after unlock. Manual backup tests checked that an unavailable vault prevents archive creation.
- AC4 — VaultService tests used controlled key stores for restart, cross-device recovery, failed rebinding, Linux backend restrictions, fingerprint rejection and reset. LegacyBackupManager tests separately checked version 7 archive reads and writes.
- AC5 — Reset tests checked that ordinary settings survive. IPC tests rejected sensitive requests without a window. Tests for omlx, the setup dialog, the key drawer and Vertex AI checked that viewing a key does not save it.
- AC6 — This run passed 902 main-process tests in 29 files, 418 renderer tests in 38 files and 9 shared IPC tests in one file. Repository, translation, type, lint, formatting and build checks passed.

Native macOS Keychain, Windows DPAPI and Linux Secret Service interactions and packaged application execution were not tested.
