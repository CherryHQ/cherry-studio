---
description: Credential storage, lock states, recovery and protection limits for the local SQLite vault
sources:
  - src/shared/utils/vault.ts
  - src/renderer/hooks/useVaultSecretReveal.ts
  - src/main/data/vault
---

# Credential vault

English | [中文](credential-vault.zh.md)

The main process owns the vault. Migration 0071 adds the tables. After it verifies the OS slot and before it calls `adoptKey`, the service migrates the supported provider, MCP, preference, channel and plugin fields in one transaction. Immediately after commit, the service reloads the preference cache from storage. For a live database file, a worker truncates the WAL, runs `VACUUM`, and truncates the WAL again. Startup waits for the worker and prevents quit. The upgrade window appears if cleanup takes more than one second. In-memory databases and staged restores run the same cleanup synchronously. It records completion only after cleanup succeeds so startup can retry an interrupted migration. If migration or cleanup fails, the vault stays locked. Only after success does `adoptKey` set the unlocked state and notify preference subscribers. Business rows contain references scoped to their owner and field. Write the secret and its reference in the same transaction.

## Keys and storage

Each secret has a random 32-byte data key. AES-256-GCM protects the payload and wraps the data key under a random 32-byte vault master key. Authenticated data binds both records to the partition, key, schema and version. The service verifies the master key against the fingerprint in `app_state` before use.

Electron `safeStorage` protects the device key slot. Linux rejects `basic_text` for encryption and requires the `v11` ciphertext prefix.

## Access contract

| State | Behavior |
| --- | --- |
| `unavailable` | A new vault has no usable OS slot. Linux `basic_text` retains legacy plaintext storage only if no vault data or references exist. Other unavailable stores block protected operations with `VAULT_UNAVAILABLE`. |
| `locked` | Settings and ordinary data remain accessible. Protected operations fail with `VAULT_LOCKED`. Missing metadata with existing vault data or references must never trigger key replacement. |
| `unlocked` | Main-process consumers can resolve secrets. The service refreshes preferences before dependent services start. |

Use masked metadata for settings, caches and previews. An empty edit retains a saved value. Use the field's explicit deletion operation to clear it. Never copy a reference between owners. The `vault.secret.reveal` request resolves one eligible address. It excludes plugin secrets and provider OAuth tokens. Keep revealed values out of logs and persistent renderer state.

The IPC handler checks the sender's window ID. Requests without a window fail with `VAULT_WINDOW_REQUIRED`. A missing or restricted reveal target returns `VAULT_REVEAL_FORBIDDEN`. Work that requires a running vault fails with `VAULT_STOPPED` after shutdown.

The MCP API and form show only a mask for `oauth.clientSecret`. If a legacy row contains only the mask in this field, migration removes the placeholder. Enter the secret again. The main process resolves the secret for runtime use. Reveal requests and MCP exports exclude it. Omit `oauth` or keep the mask to retain the secret. Clear the field in the form to submit an OAuth object without the secret. If the server URL, client ID, or authorization server metadata URL changes, clear or re-enter the secret. Remove the old OAuth storage partition only when no other server uses it. Ordinary backups include the secret. Restore encrypts it with the destination vault.

## Recovery and limits

Ordinary backups contain readable credentials. Store them in a trusted location. After the snapshot matches the live database fingerprint, the main process resolves the five domains in the private snapshot. It removes vault rows, slots and metadata from that copy. When `canAccessSecrets` is false, Main skips all scheduled backups and MCP recovery. It preserves subscriptions and tasks. Manual backup stops before copying files. This applies to both locked and unavailable stores except for the Linux legacy mode described above.

On restore, the main process rejects device-bound data. On a supported system it verifies a fresh OS slot, encrypts the staged credentials and checks each ciphertext. After commit, it truncates the WAL, runs `VACUUM` and truncates the WAL again before it records completion and permits the restore journal. Backups that predate the vault schema follow the existing preboot upgrade path.

If the OS key store fails, restore access and restart the application or restore a portable backup. The application preserves the locked rows. If both the key and backups are lost, the credentials can be unrecoverable.

The vault protects migrated fields in database copies. It does not encrypt entire backups, old copies, chat text or external CLI files. A process with access to the user's OS key store or main-process memory can still obtain secrets.

Web Search and File Processing store API keys by array index. When a user deletes a key before the last index, the renderer temporarily reads the last masked key and moves it into the deleted slot. This changes the order of the remaining keys. A main-process operation that deletes and reindexes slots in one transaction would remove this exposure.

## Add a sensitive field

1. Define the address in `@shared/utils/vault` for fields that both processes use. Keep plugin addresses in Main.
2. In the table owner, use the `VaultService` methods that end in `Tx` through `application.get('VaultService')`. The implementation is in `@data/vault/VaultService`. Pass the same transaction for the secret and its reference. Include the field in migration and backup export. Mask write responses and preserve unrelated settings.
3. For a preference, set `sensitive` in the [source definition](../data/preference-schema-guide.md). Use `true` for a scalar or a map of field names to booleans for a structured preference. Mark false positives with `false`. Run `pnpm data:generate` and implement structured field handling in `sensitivePreferences.ts`.
4. For a new partition, register its transaction transform and reference check in `vaultDomains`. Plan a separate upgrade for plaintext in databases that already completed migration.
5. For explicit viewing, use `useVaultSecretReveal` in the renderer. Show the value in place. Keep it separate from the edit draft and save callbacks.

`src/main/data/vault/VaultService.ts` coordinates the five table owners in one transaction. Local and remote backups use the same snapshot conversion. Local data that needs no credentials remains available.
