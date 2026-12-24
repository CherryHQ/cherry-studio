---
description: Credential storage, lock states, recovery and protection limits for the local SQLite vault
sources:
  - src/main/services/vault
  - src/main/data/vault
---

# Credential vault

The main process owns the vault. Migration 0066 adds the tables. After a successful unlock, the service migrates the supported provider, MCP, preference, channel and plugin fields in one transaction. Business rows contain references scoped to their owner and field. Write the secret and its reference in the same transaction.

## Keys and storage

Each secret has a random 32-byte data key. AES-256-GCM protects the payload and wraps the data key under a random 32-byte vault master key. Authenticated data binds both records to the partition, key, schema and version. The service verifies the master key against the fingerprint in `app_state` before use.

Each slot protects the same master key. Electron `safeStorage` enables automatic unlock on supported systems. Linux rejects `basic_text` and requires the `v11` ciphertext prefix. Optional passphrase and recovery-code slots use scrypt with fixed parameters and a random salt.

## Access contract

| State | Behavior |
| --- | --- |
| `unavailable` | A new vault has no usable OS slot. Set a passphrase to initialize it. Protected operations fail with `VAULT_UNAVAILABLE`. |
| `locked` | Settings and ordinary data remain accessible. Protected operations fail with `VAULT_LOCKED`. Missing metadata with existing vault data or references must never trigger key replacement. |
| `unlocked` | Main-process consumers can resolve secrets. The service refreshes preferences and notifies dependent tasks after unlock. |

Use masked metadata for settings, caches and previews. An empty edit retains a saved value. Use the field's explicit deletion operation to clear it. Never copy a reference between owners. The `vault.secret.reveal` request resolves one eligible address. It excludes plugin secrets and provider OAuth tokens. Keep revealed values out of logs and persistent renderer state.

## Recovery and limits

Set up a portable slot before moving devices. Create a new backup after each slot change. A recovery code is displayed once. It can unlock backups that contain its slot. Recovery still unlocks the current session if the new OS binding fails. Changing a passphrase requires the current passphrase. Removing one requires a verified OS slot.

If no unlock method works, confirmed reset deletes vault data and dependent references together. Users must enter the credentials again. Chats and knowledge bases remain available.

The vault protects migrated fields in database copies. It does not encrypt entire backups, old copies, chat text or external CLI files. A process with access to the user's OS key store or main-process memory can still obtain secrets.
