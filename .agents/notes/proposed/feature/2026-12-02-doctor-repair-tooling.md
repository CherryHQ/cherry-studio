# Agent Note: Out-of-app Doctor repair tooling for a Cherry Studio that cannot boot

Status: proposed

English | [中文](2026-12-02-doctor-repair-tooling.zh.md)

## Problem

Cherry Studio's existing recovery paths all assume the process starts. `DoctorService` runs in the `WhenReady` phase and is reachable only from a running window. The boot-config failure dialog only covers an unreadable boot config. The backup-restore gate requires the app, the UI, and a synchronously opening database. When `DbService` fails, the fatal-service dialog offers Exit and Restart, and the top-level catch logs and exits. A user whose database is corrupted, whose SQLite file was truncated, or whose migrations no longer apply has no path inside the product: they see a quit dialog or a crash loop, and their only recourse is manual file surgery or reinstalling, which discards their data.

Supporting these users also requires an agent. Choosing a fix for a damaged schema, a stale lock, a partial restore journal, or a bad preference blob is a judgment task, and pinning every fix in code would ship speculative repairs. The tool must therefore be able to run a model without the app, while guaranteeing that user data is recoverable and that the model cannot silently destroy it.

## Proposal

Ship an independent `packages/doctor/` package that runs outside Electron: a verified bootstrap script, a TypeScript CLI executed by the Bun runtime, and a Crush agent that performs the repair. The CLI is a state machine around three invariants: nothing is modified before a verified backup exists, no model validation means no repair, and every destructive step is recorded in a ledger that gates rollback. The package is published as per-platform archives for a hosted one-line entrypoint and is also copied into app resources so a running app can hand it to the user.

### Delivery and bootstrap

`packages/doctor/` is a private ESM package built with tsdown to a single `dist/doctor.mjs`. A repository script assembles one archive per supported target: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`. Each archive contains `doctor.mjs`, the `crush/` prompt assets, the platform's Bun binary from `resources/binaries/<platform>-<arch>/`, and the shell entrypoints. The assembler writes `checksums.txt` and `manifest.json` next to the archives. Uploading to a host is a release step, not part of this PR; the base URL is a build-time input and every entrypoint accepts `CHERRY_DOCTOR_BASE_URL` and version overrides for testing.

The hosted entrypoints are `doctor.sh` (macOS, Linux, `curl -fsSL <base>/doctor.sh | sh`), `doctor.ps1`, and a `doctor.cmd` wrapper that runs the PowerShell script without an execution-policy change for double-click users. Each entrypoint detects OS and arch, resolves a scratch directory, downloads `manifest.json` and the matching archive, verifies every SHA-256 before extraction, extracts into the scratch directory, and execs `bun doctor.mjs`. Downloads require HTTPS; plain HTTP is accepted only for loopback during tests. No Node, Python, `sqlite3`, or WSL is required, because Bun is bundled and provides `bun:sqlite`.

Crush itself is not shipped. When a repair starts, the doctor downloads the pinned release asset for the current target from the official `charmbracelet/crush` GitHub release, verifies it against a SHA-256 allowlist, extracts it into the session's `downloads/` directory, and reuses that verified binary for any later attempt in the same session. This keeps the archives and the bundled app resources small and leaves the binary's redistribution to the upstream release host. A failed download or checksum check stops the run before the ledger leaves `backup`, so nothing is modified and no rollback is needed.

### Phase 1 — read-only preflight

The doctor opens the terminal in interactive mode and refuses to run when stdin is not a TTY. Before any write:

1. **Locate user data.** Portable builds use `<exe dir>/data` when `PORTABLE_EXECUTABLE_DIR` is set. Otherwise `bootConfigService`'s contract is reproduced by reading `~/.cherrystudio/boot-config.json` key `app.user_data_path[normalizedExecutablePath]`. Otherwise the platform default: `~/Library/Application Support/Cherry Studio` on macOS, `%APPDATA%\Cherry Studio` on Windows, `~/.config/Cherry Studio` on Linux. If several database candidates exist, the doctor reports each with size and mtime, prefers the one matching the resolved user data, and lets the user choose rather than guessing silently. The database is `<userData>/Data/cherrystudio.sqlite`; logs are `~/Library/Logs/Cherry Studio` on macOS and `<userData>/logs` elsewhere.
2. **Detect a running instance.** The app holds a single-instance lock; the doctor detects it and offers Quit and continue or Abort, because repair on a live SQLite file is unsafe.
3. **Diagnose.** `PRAGMA quick_check` and, when it fails, `PRAGMA integrity_check`; zero-byte database; orphaned `-wal`/`-shm`; missing or ahead-of-code migrations in `__drizzle_migrations` versus the packaged migration list; unreadable `Data/restore-journal.json` or a staging directory left by an interrupted restore; `app-error.*.log` fatal entries and the last crash timestamps; unavailable or read-only data directory and free-space check.
4. **Report.** Each finding gets a stable category, the evidence path, and the repair strategy the agent will be asked to follow. Preflight never writes to user data.

### Phase 2 — provider and model discovery

Read-only queries against `user_provider` and `user_model`:

- enabled providers with at least one enabled API key; key values stay in memory;
- the effective base URL per provider: a user endpoint override from `endpoint_configs['openai-chat-completions']` first, then the bundled `packages/provider-registry/data/providers.json` entry matched by `providerId` or `presetProviderId` for the active edition;
- enabled chat models joined to their provider, with capabilities, context window, pricing, and whether the row is user-added;
- the user's current default model, when the preference source is readable.

The doctor ranks only candidates it can validate in v1: an OpenAI-compatible `chat/completions` endpoint with a usable API key. The ordering is: the user's current default, then function-call plus reasoning plus long-context capability, then cheaper input-plus-output price, then non-user-added, then provider order. The doctor prints the chosen model, its provider, and a notice that repairing with it may incur provider charges. In manual mode the same list is offered for selection. If no candidate can be validated, the doctor stops before backup and prints what is missing; it never falls back to an unvalidated model, because an invalid model would burn the single repair attempt.

Validation sends `GET /models` (best effort) and then one `POST /chat/completions` with temperature 0, `max_tokens: 8`, and a prompt requiring the exact reply `OK_CHECK`; whitespace is trimmed, and any other content is a failure. The candidate chain is bounded by a per-request timeout and a total attempt limit, and each failure is reported with its HTTP status or transport error. Providers that need Anthropic, Gemini, OAuth, IAM, or Cherry-managed auth are excluded in v1; the report says so instead of pretending to validate them.

### Phase 3 — backup, risk gate, and Crush repair

Backup runs before the agent starts and is produced by the doctor, not by the model. Default mode `full` archives `Data`, `Runtime`, and `Local Storage` minus restore staging and restore sessions, plus the newest log files and `boot-config.json`; `db` mode archives only the database, `boot-config.json`, and the newest logs; `minimal` archives only the database. The archived database is a `VACUUM INTO` snapshot, so it is a consistent image including committed WAL content without touching the live database. The archive is written outside the data directory, its SHA-256 is recorded, and the ledger moves to `backup` only after reopening the archive and checking the database inside it.

The doctor then prints the exact changes the repair may make, the file-level scope, and that Crush will run with both yolo levels (`-yy`), which permits any command the user account can run, and that the risk is the user's ("风险自担"). The run proceeds only after an explicit typed confirmation; a second confirmation is required when `full` backup was declined in favor of `db` or `minimal`.

Only after that confirmation does the doctor download and verify Crush into the session's `downloads/` directory. The ledger stays in `backup` until the binary is ready, then moves to `running` immediately before the process starts.

Crush runs as:

```
crush run --cwd <userData> -D <sandbox data dir> -y -y \
  --prompt <crush/AGENTS.md> --prompt <crush/skills/cherry-doctor/SKILL.md> --prompt <generated context>
```

with `CRUSH_GLOBAL_CONFIG` pointing at a `0700` temporary directory containing a generated `crush.json` (provider and model entries, permissions), `CRUSH_SKILLS_DIR` at the packaged skills, `CRUSH_DISABLE_PROVIDER_AUTO_UPDATE=1`, and `CRUSH_DISABLE_METRICS=1`. The user's global Crush configuration and skills are never read or written; the temporary directory is deleted after the run.

The prompts define the contract: diagnose from evidence, make the smallest change that restores boot, never delete user rows or conversation data, never print or persist API keys, never modify the backup, append each action and its result to `PROGRESS.md` and `COMMANDS.md`, record findings in `FINDINGS.md`, and stop and report when the evidence is insufficient instead of guessing. The doctor watches the ledger transition from `running` to `succeeded`/`failed`; if Crush exits or the terminal dies while the state is `running`, the outcome is `failed`, which is the rollback trigger.

### Phase 4 — verification, rollback, cleanup

The ledger has `preflight`, `backup`, `running`, `succeeded`, `failed`, and `rolled_back` states, plus the preflight install fingerprint (resolved data path, SQLite file identity and size) and the backup digest. After Crush exits, the doctor verifies boot: quit any running instance, relaunch the app, wait a bounded interval, require the process to stay alive and no new fatal entry to appear.

- Success: print a report of what changed and where the backup is, then offer to delete the sandbox data directory, the temporary Crush config, and the scratch download; the backup is retained by default and only deleted on an explicit second answer.
- Failure: roll back, but only when the ledger says `running` or `failed`. If the current database identity differs from the preflight fingerprint (the user reinstalled and a fresh database exists), the doctor does not overwrite it; it restores the backup into a quarantine directory and explains both paths. Otherwise it copies the backup database into place behind a single `ATTACH` transaction (`INSERT OR REPLACE` over the snapshot's account range followed by removing that range's new rows), which auto-rolls back on any statement failure, or file-swaps when the live database is too corrupt to open. The boot config is restored from the backup, the app is relaunched, and the ledger becomes `rolled_back`.
- The backup remains the recoverable artifact in every outcome.

API key values never enter the ledger, report, `FINDINGS.md`, Crush configuration on disk beyond the generated provider entry, or terminal output; they are redacted in all printed and persisted text by construction, and a unit test scans the report and ledger for key material.

### App packaging

`scripts/packaging/before-pack.js` copies the built package (bundle, prompts, skills, provider registry, shell entrypoints) to `resources/doctor/`, and `electron-builder.yml` adds `resources/doctor → doctor` to `extraResources`. A packaged app can therefore run the same doctor without a separate install. When startup fails fatally — a `ServiceInitError` handled by the Application dialog, or an unexpected error that reaches the top-level catch — the error dialog offers **Run Doctor** next to Exit and Restart. Choosing it launches the bundled `bun doctor.mjs --user-data <current user data> --executable <app executable> --locale <en|zh>` in a new interactive terminal (Terminal on macOS, a new console on Windows, a detected terminal emulator on Linux) and exits the app, because Doctor requires a TTY and must run without a live SQLite handle. The button is hidden when the payload is missing (for example an unbootstrapped development checkout), and the top-level catch shows an Exit/Run Doctor dialog only after Electron is ready.

## Alternatives considered

- Extend the in-app `DoctorService`: it cannot run when the process cannot bootstrap, which is the entire target population.
- A second Electron binary or a minimal Node runtime: hundreds of megabytes, still needs native SQLite, and does not solve hosting.
- Plain Node plus `node:sqlite`: requires a user-installed runtime, and the module is experimental and version-gated.
- Shell plus `sqlite3` CLI: `sqlite3` is not present on stock Windows, and JSON extraction from provider rows in shell is brittle.
- Reuse the app's bundled `better-sqlite3` under `ELECTRON_RUN_AS_NODE`: the native module is bound to Electron's ABI and is the first thing a reinstall removes, so it cannot be the recovery path.
- Download and run Claude Code instead of Crush: a larger binary for the same single-purpose repair, and no reason to prefer it.
- Ask the model to print SQL that the doctor applies: safer, but it removes the agent's ability to inspect logs, schemas, and file state, which is where most non-database failures live.
- Write provider credentials into the user's global Crush config: persists a copy of API keys in another location and collides with an existing configuration.
- Roll back by re-running migrations or repair logic: the previous state is unknown; only the snapshot is authoritative.
- A local web UI: more code, more security surface, and more user steps than a terminal session.

## Acceptance criteria

- AC1 — On every supported target, the hosted entrypoint downloads the manifest and archive over HTTPS, rejects an archive whose SHA-256 differs from the manifest, and starts the doctor with the bundled Bun without any preinstalled Node, Python, `sqlite3`, or WSL. (verification: packaged artifact, owner: release/tooling implementer)
- AC2 — The doctor resolves portable, boot-config-relocated, and default user data locations, reports multiple database candidates with size and mtime instead of choosing silently, and exits without writing when the user data or database cannot be found. (verification: unit, owner: preflight implementer)
- AC3 — Preflight reports a corrupt database, a zero-byte database, orphaned WAL/SHM files, migration drift, an interrupted restore journal, read-only or space-exhausted data directories, and fatal log entries, each with a category and evidence path, without modifying user data. (verification: unit + Electron fixture, owner: diagnosis implementer)
- AC4 — Provider and model discovery reports enabled providers with usable keys and enabled chat models with resolved base URLs from user overrides or the bundled registry, and neither terminal output, the report, nor any persisted artifact contains a key value. (verification: unit, owner: discovery implementer)
- AC5 — Auto mode selects the deterministic recommended model and prints the cost notice; manual mode lists the same candidates; when no OpenAI-compatible candidate exists the doctor exits before backup and names the missing capability. (verification: unit, owner: selection implementer)
- AC6 — Validation accepts only an exact `OK_CHECK` completion, iterates a bounded candidate chain on failure with per-attempt reasons, and stops without repair when no candidate passes. (verification: unit + packaged artifact with a local mock server, owner: validation implementer)
- AC7 — Before Crush starts, the selected backup mode produces an archive containing a consistent SQLite snapshot, its SHA-256 is recorded in the ledger, and the doctor reopens the archive and database to verify them; a failed backup blocks the repair. (verification: unit, owner: backup implementer)
- AC8 — The risk gate prints the repair scope, the `-yy` semantics, and the user-carries-the-risk notice, requires a typed confirmation, requires a second confirmation for a reduced backup mode, and refuses to run without a TTY. (verification: unit, owner: run-gate implementer)
- AC9 — Crush starts with the packaged prompts and skills, a temporary `0700` global config containing only the selected provider and model, the sandbox data directory, and `-yy`; the user's global Crush configuration is unchanged and the temporary config is removed after the run. (verification: unit, owner: agent integration implementer)
- AC10 — A failed or interrupted Crush run, or a relaunch that stays dead or logs a new fatal error, restores the backup database and boot config, verifies integrity, relaunches the app, and marks the ledger `rolled_back`. (verification: unit + Electron, owner: rollback implementer)
- AC11 — Rollback refuses to overwrite a database whose identity differs from the preflight fingerprint, restores into a quarantine directory instead, and reports both locations. (verification: unit, owner: rollback implementer)
- AC12 — A successful repair relaunches the app, confirms it stays alive without new fatal entries, prints a report with the backup location, and deletes sandbox and temporary files only after the user answers the cleanup prompt while retaining the backup by default. (verification: Electron, owner: verification implementer)
- AC13 — `pnpm --filter @cherrystudio/doctor build` produces one archive per supported target with `checksums.txt` and `manifest.json`, and a packaged Cherry Studio contains `resources/doctor` that runs with its bundled Bun and needs no preinstalled Node, Python, or `sqlite3`. (verification: packaged artifact, owner: release/tooling implementer)
- AC14 — The package has a bilingual user-facing repair guide and the Agent Note triplet passes the documentation gates. (verification: docs gate, owner: documentation implementer)
- AC15 — A fatal startup failure shows a dialog with **Run Doctor** beside Exit and Restart (Exit only in the top-level catch), launching the packaged Doctor in an interactive terminal against the current user data directory with the app executable and locale, then exiting; the action is absent when the payload cannot be resolved. (verification: unit + packaged artifact, owner: startup launcher implementer)
- AC16 — Crush is not shipped in the archives or app resources; after backup and the risk acknowledgment, the doctor downloads the pinned release asset for the current target, rejects a checksum mismatch, extracts the binary into the session's `downloads/` directory, reuses a verified copy within the session, and stops before `running` with a clear error when the download fails. (verification: unit, owner: agent integration implementer)

## Risks

- `-yy` gives the model arbitrary command execution with the user's privileges. The backup, the ledger-gated rollback, the scratch working data, and the explicit risk notice reduce but do not eliminate this; the Spec does not claim a sandbox. A model that damages files outside the backup scope cannot be fully recovered, which is why `full` is the default and reduced modes require a second confirmation.
- The repair model reads provider credentials and may read conversation content from the database. Keys never leave the machine except to the selected provider's endpoint, and the prompts forbid printing them, but the model provider's data handling applies to what is sent.
- Backups of a large `Data` directory can be gigabytes. Preflight reports the estimated size and free space, and `db` mode exists for space-constrained machines at the cost of a narrower restore.
- Rollback restores the pre-repair state and therefore discards any legitimate writes made between the backup and the rollback, including user actions in a briefly running app; the fingerprint guard prevents overwriting a fresh install.
- Crush is downloaded at repair time from the official release host and pinned by version and a SHA-256 allowlist; a failed download or checksum mismatch blocks the repair before anything changes. The binary is not redistributed with the doctor, so the repair now depends on that host being reachable.
- Provider coverage in v1 is limited to OpenAI-compatible key auth. Users of Anthropic-only, Gemini-only, OAuth, IAM, or Cherry-managed providers cannot run the repair until a later adapter validates their endpoint; the doctor reports this instead of performing an unvalidated repair.
- A hosted bootstrap script is itself a supply-chain surface. It is limited to HTTPS, manifest checksums, and a fixed base URL, but compromise of the host would still serve a malicious doctor; signing the manifest is a possible follow-up.
- Linux support targets glibc; musl distributions and unsupported architectures are not covered by v1.
