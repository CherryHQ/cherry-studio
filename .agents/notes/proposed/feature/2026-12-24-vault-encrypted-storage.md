# Agent Note: Encrypt stored credentials with a local vault

Status: proposed

English | [中文](2026-12-24-vault-encrypted-storage.zh.md)

## Problem

SQLite stores credentials for providers, MCP servers, preferences, agent channels, and plugins. A database copy or backup can expose those credentials. Routine settings reads also carry some credentials into the renderer, where ordinary display and editing do not require their values.

## Proposal

Move the five credential domains into a local vault in one database transaction. Store opaque references in the business rows and use AES-256-GCM with a fresh data key per secret. Bind ciphertext and its wrapped data key to the secret's address, schema, and version. Check the vault master key against a stored fingerprint before use. Preserve existing rows and fail closed if the vault metadata is missing but vault data or references remain.

Use the OS key store for automatic unlock where supported. On Linux, reject weak key-store backends and ciphertext formats. Add optional scrypt-protected passphrase and recovery-code slots for restore on another device. Allow passphrase initialization for a new vault without a usable OS key store. On another device, a valid recovery credential unlocks the vault even if binding it to the new OS key store fails. A new backup is necessary after recovery protection changes.

Keep plaintext within the main process for routine operations. Return masked projections to the renderer. Permit explicit viewing or copying of one eligible credential at a time. Plugin secrets and provider OAuth tokens always stay in the main process. Editing distinguishes keeping, replacing, and deleting a secret. The Security and Vault settings page shows vault status, recovery controls, and protected credential metadata. If the vault is locked, pause tasks that need its credentials and resume them after unlock. A confirmed reset clears vault data and dependent references in one transaction.

## Alternatives considered

- Full database encryption protects more data and adds a database engine migration. This proposal limits encryption to supported credentials.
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
