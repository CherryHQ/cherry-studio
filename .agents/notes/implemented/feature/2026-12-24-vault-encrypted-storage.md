# Agent Note: Encrypt stored credentials with a local vault

Status: implemented

English | [中文](2026-12-24-vault-encrypted-storage.zh.md)

## Problem

SQLite stores credentials for providers, MCP servers, preferences, agent channels, and plugins. A database copy or backup can expose those credentials. Routine settings reads also carry some credentials into the renderer, where ordinary display and editing do not require their values.

## Decision

Move the five credential domains into a local vault in one database transaction. Store opaque references in the business rows and use AES-256-GCM with a fresh data key per secret. Bind ciphertext and its wrapped data key to the secret's address, schema, and version. Check the vault master key against a stored fingerprint before use. Preserve existing rows and fail closed if the vault metadata is missing but vault data or references remain.

Electron `safeStorage` protects the local master key. Verify the OS slot before committing the initial migration. Linux with `basic_text` keeps legacy plaintext storage only for databases with no vault data or references. If an existing OS slot cannot unlock, keep the ciphertext intact and block credential operations. Restore key store access and restart the app, or restore an ordinary backup.

Settings receive masked values. A window can request one eligible credential at a time. Plugin secrets and provider OAuth tokens stay in the main process.

## Alternatives considered

A separate recovery password adds a new failure mode for users who forget it. A device-bound backup prevents migration to a new machine. Export readable credentials in the private backup copy and remove local keys and references from that copy. Keep password protection for the entire archive as a separate feature.

## Consequences

Treat ordinary backups as sensitive files. Anyone with the archive can read the credentials. On supported devices, restore creates a fresh master key in staging and verifies the credentials before scheduling replacement. Older databases without vault tables follow the existing upgrade path. Losing both the OS key and all portable backups can make credentials unrecoverable.

## Verification

- AC1 — SQLite tests verified atomic migration of all five credential domains and rollback on a write failure.
- AC2 — Preference and IPC tests verified masked responses, ownership checks and restricted reveal.
- AC3 — BackupManager tests verified that OS key store failure prevents journal creation and removes staging.
- AC4 — A SQLite snapshot test restored 17 credentials with a second simulated OS key store and compared every value.
- AC5 — IPC tests rejected requests without a window. Locked preference writes preserved the saved value.
- AC6 — The targeted service and renderer suites passed. The macOS backup dialog warned about readable credentials.

Run these checks for migration, preferences, backup recovery and credential input.

```sh
pnpm db:migrations:check
pnpm exec vitest run src/main/data/vault/__tests__/VaultService.test.ts src/main/data/__tests__/PreferenceService.vault.test.ts src/main/services/__tests__/LegacyBackupManager.test.ts src/renderer/components/vault/__tests__/VaultSecretInput.test.tsx
```
