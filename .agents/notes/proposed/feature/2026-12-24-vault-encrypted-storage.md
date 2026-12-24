# Agent Note: Encrypt stored credentials with a local vault

Status: proposed

English | [中文](2026-12-24-vault-encrypted-storage.zh.md)

## Problem

SQLite stores credentials for providers, MCP servers, preferences, agent channels, and plugins. A database copy or backup can expose those credentials. Routine settings reads also carry some credentials into the renderer, where ordinary display and editing do not require their values.

## Proposal

Move the five credential domains into a local vault in one database transaction. Store opaque references in the business rows and use AES-256-GCM with a fresh data key per secret. Bind ciphertext and its wrapped data key to the secret's address, schema, and version. Check the vault master key against a stored fingerprint before use. Preserve existing rows and fail closed if the vault metadata is missing but vault data or references remain.

Use the OS key store for automatic unlock where supported. On Linux, reject weak key-store backends and ciphertext formats. Add optional scrypt-protected passphrase and recovery-code slots for restore on another device. Allow passphrase initialization for a new vault without a usable OS key store. On another device, a valid recovery credential unlocks the vault even if binding it to the new OS key store fails. A new backup is necessary after recovery protection changes.

Keep plaintext within the main process for routine operations. Return masked projections to the renderer. Permit explicit viewing or copying of one eligible credential at a time. Plugin secrets and provider OAuth tokens always stay in the main process. Editing distinguishes keeping, replacing, and deleting a secret. The Security and Vault settings page shows vault status, recovery controls, and protected credential metadata. If the vault is locked, pause tasks that need its credentials and resume them after unlock. A confirmed reset clears vault data and dependent references in one transaction.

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
  +-- recovery-code (optional, portable): 32B high-entropy code wrapped with the same fixed scrypt parameters
```

- **Business rows**: replace plaintext secrets with opaque references (`__cherry_vault_v1__:<partition>/<encoded-key>`) so SQLite business tables hold no raw keys.
- **`vault_secret`**: stores encrypted payloads, wrapped data keys, and non-secret display metadata (`masked_hint`, `display_name`) for zero-decryption list queries.
- **`vault_key_slot`**: stores wrapped copies of the same `VMK` per slot kind (`os-keychain`, `passphrase`, `recovery-code`). The `VMK` never touches disk in plaintext.
- **`app_state['vault:meta']`**: stores `HMAC-SHA256(VMK, 'cherry-vault-vmk:v1')` to verify every unwrapped `VMK` without allowing `VMK` reconstruction, plus the one-time migration marker.

### Recovery when a key is forgotten

The vault never locks the user out of non-secret app data such as chats, topics, assistants, or knowledge bases.

| Scenario | Decryptable | Recovery path |
| --- | --- | --- |
| Same device, recovery passphrase forgotten | Yes | The `os-keychain` slot unlocks the `VMK` automatically; the user can overwrite the recovery passphrase or generate a new recovery code in Security settings without the old passphrase. |
| New device or OS reinstall, recovery passphrase forgotten | Only with recovery code | Enter the recovery code (shown once at creation, reusable for matching backups) to unwrap the `VMK` and re-bind the new OS key store. Without a recovery slot or code, ciphertext is cryptographically unrecoverable. |
| All unlock methods lost | No | Run a confirmed vault reset in Security settings. One transaction clears `vault_*` and dependent business references, then re-initializes the vault. Chats, knowledge bases, and general settings remain intact; users re-enter API keys. |

### Security model and boundaries

- **Authenticated encryption and tamper resistance**: each secret uses a fresh 32-byte DEK, 12-byte random IV, and AES-256-GCM with deterministic AAD (`v`, `partition`, `secretKey`, `schemaType`, `version`). Moving ciphertext across rows or partitions fails authentication. Passphrase and recovery-code slots enforce fixed v1 `scrypt` parameters (`N=131072, r=8, p=1, maxmem=256MB`) in code rather than reading parameters from the database.
- **Process boundary and least privilege**: `VMK` and decryption stay inside the Electron main process and `VMK` is zeroed on shutdown. List queries, write responses, preference broadcasts, renderer caches, and logs carry only masked metadata. Explicit single-secret reveal (`vault.secret.reveal`) enforces a server-side allowlist that permanently blocks `plugins` and `provider.oauth`; write paths reject `vaultRef` values owned by another entity or field.
- **Backup and cross-device safety**: backup archives contain only encrypted `vault_secret` rows so third-party storage (WebDAV, S3, Nutstore) never receives plaintext API keys. Backup connection tests reuse a saved credential only when the target host/endpoint and account match the saved configuration.
- **Fail-closed key-store integrity**: missing `vault:meta` with remaining slots, secrets, or references locks the vault instead of generating a new `VMK`. On Linux, the key store rejects `basic_text` and enforces the `v11` ciphertext prefix to block Chromium's hardcoded `v10` fallback; environments without a secure OS key store refuse plaintext fallback and require passphrase initialization.
- **Threat-model boundary**: this design protects against leaked cloud backups, shared or exfiltrated SQLite files, unauthorized local file scans without key-store access, and renderer/cache/log exposure. It does not defend against same-user local malware that already holds OS key-store access or injects into main-process memory; an interactive app lock or biometric gate is left to future work.

## Alternatives considered

| Approach | Typical users | Why it was not chosen for v1 |
| --- | --- | --- |
| Electron `safeStorage` + SQLite envelope encryption with multi-slot `VMK` (chosen) | VS Code, Cursor, Postman | Aligns with the standard Electron `SecretStorage` pattern, adds zero native dependencies, and extends it with portable `scrypt` recovery slots for offline cross-device backups. |
| Full-database encryption (`SQLCipher`) | Signal Desktop, Joplin | Protects chat contents as well, but replaces the `better-sqlite3` native build and ABI chain, still requires OS key storage for the DB key, and risks locking all chat history if the key store fails. |
| One OS keychain item per secret (`keytar`, `@napi-rs/keyring`) | Legacy Electron apps | `keytar` is archived, Windows Credential Manager enforces a 2560-byte entry limit (breaking Vertex GCP JSON), macOS triggers repeated keychain prompts on updates, and entries do not travel with backups. |
| External secret managers (1Password, Bitwarden, OpenBao) | Enterprise or power users | Unsuitable as a default for community desktop users without external infrastructure; better suited as an optional future backend. |

- OS key-store-only protection simplifies local unlock and leaves a backup dependent on its original device.
- Custom named secrets and shell injection expand the use cases and need separate authorization and runtime designs. This version covers existing SQLite credential fields.

## Acceptance criteria

- AC1 — In real SQLite, migration and credential writes in all five domains leave no plaintext in the affected rows, and a failed transaction rolls back the ciphertext and business records together (verification: main SQLite integration)
- AC2 — Ordinary responses, broadcasts, cache, and logs contain no plaintext credentials, single-secret reveal enforces its allowlist, and writes reject references from other entities (verification: main IPC and renderer)
- AC3 — While locked, settings remain accessible, dependent tasks pause, and no replacement key or credential is generated from a reference or mask; unlock refreshes preference storage and resumes dependent tasks (verification: main lifecycle and renderer)
- AC4 — Same-device unlock, cross-device recovery with and without successful key-store binding, Linux key-store rules, passphrase initialization, version 7 backup upgrade, fingerprint rejection, and reset without dangling references work as specified (verification: main SQLite and Electron)
- AC5 — Provider key rotation, deduplication, OAuth refresh and authorized device export, MCP reconnection and safe export, channel registration, plugin cleanup, backup, and on-demand note export retain their business contracts (verification: main and renderer integration)
- AC6 — The security settings and credential forms pass their tests, and the bilingual note transition, migration, localization, lint, type and build checks pass (verification: renderer and repository gates)

## Risks

- Existing database copies and backups can still contain plaintext credentials. Backups without a usable recovery slot require the original OS key store.
- An unavailable OS key store requires the user to set a passphrase before writing credentials. Losing all applicable unlock methods requires a reset, which deletes protected credentials.
- The migration covers SQLite credential fields. Chat contents and separate configuration files can still contain secrets.
