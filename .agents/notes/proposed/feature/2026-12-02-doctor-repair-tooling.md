# Agent Note: Out-of-app Doctor service with a local repair UI

Status: proposed

English | [中文](2026-12-02-doctor-repair-tooling.zh.md)

## Problem

Cherry Studio's existing recovery paths all assume the process starts. When `DbService` fails, the fatal-service dialog offers Exit and Restart, and in-app recovery is unreachable. A user whose database is corrupted, whose SQLite file was truncated, or whose migrations no longer apply sees a quit dialog or a crash loop; their only recourse is manual file surgery or reinstalling, which discards their data.

The first implementation of this tooling is a TypeScript CLI run by Bun in a Terminal, driving the external Crush agent. It repairs correctly, but its interface is the raw agent reasoning stream: English prose, no step structure, no progress, and no way to stop or understand what is happening. Supporting these users requires a judgment-capable agent, but presenting that agent's private reasoning as the product surface is the wrong interface.

## Proposal

Replace the CLI with a single self-contained Go service, released from the standalone `CherryHQ/cherry-studio-doctor` repository, that owns the whole repair: preflight, backup, model validation, an in-process repair agent, verification, rollback, and a local web UI served from embedded assets. It runs without Electron and without a runtime: one statically linked binary per target, no Bun, no Node, no downloaded agent.

The service lives in its own repository so it can be versioned, tested, and released independently. The Electron app adds only a launcher that spawns the detached service and exits; packaging downloads the pinned release asset; no Doctor logic lives in `src/main/`.

### Package boundary

```
cherry-studio-doctor/         # standalone repository
  main.go                     # serve (default) | run
  internal/
    preflight/                # user data discovery, diagnosis, fingerprints
    backup/ archive/          # tar.gz snapshot, verify, restore
    ledger/                   # state machine, atomic persistence
    providers/                # DB discovery, registry, ranking, validation
    agent/                    # in-process tool-calling repair loop
    verify/                   # relaunch, liveness, log scan
    report/ redact/           # markdown report, redaction
    server/                   # 127.0.0.1 HTTP, token, SSE, actions
      ui/                     # embedded HTML/CSS/JS, zh/en
  .github/workflows/          # CI (gofmt/vet/test/build) and tag releases
  docs/                       # bilingual repair guide
packages/doctor/              # monorepo glue
  scripts/fetch-doctor.cjs    # download and verify the release asset
  bin/<platform>-<arch>/      # development binary (gitignored)
```

The standalone repository is the only implementation; the TypeScript engine, Bun payload, Crush assets, shell entrypoints, and tsdown config are deleted from the monorepo.

### Delivery

`go build -trimpath -ldflags="-s -w"` with `CGO_ENABLED=0` produces one binary per target: `darwin-arm64`, `darwin-amd64`, `linux-amd64`, `linux-arm64`, `windows-amd64`. SQLite comes from the pure-Go `modernc.org/sqlite` driver, so cross-compilation needs no C toolchain. The UI bundle, agent prompt, and provider registry are embedded with `go:embed`; the payload is a single executable. CI in the Doctor repository runs `gofmt`, `go vet`, `go test`, and the build matrix; a version tag publishes raw assets named `cherry-studio-doctor-<goos>-<goarch>[.exe]` plus `checksums.txt`.

The app is the primary entry: the startup-failure dialog spawns the bundled binary detached, and the binary opens the local UI in the default browser. A user who cannot start the app can run the same binary standalone with `--user-data`, `--executable`, and `--locale`. No runtime dependency is installed.

### Phase 1 — read-only preflight

1. **Locate user data.** An explicit `--user-data` wins. Otherwise reproduce `bootConfigService`: `PORTABLE_EXECUTABLE_DIR/data`, then `~/.cherrystudio/boot-config.json` key `app.user_data_path[normalizedExecutablePath]`, then the platform default. Multiple database candidates are listed with size and mtime and chosen by the user in the UI.
2. **Wait for the failing process.** The launcher passes `--parent-pid`; the service polls until that PID exits (bounded) before opening the database, because the app holds the single-instance lock and leaves SQLite WAL behind on `app.exit`. Standalone runs have no parent to wait for, so the user must close Cherry Studio before starting a repair.
3. **Diagnose.** `quick_check` and, on failure, `integrity_check`; zero-byte database; orphaned `-wal`/`-shm`; missing or ahead-of-code migrations in `__drizzle_migrations`; unreadable `Data/restore-journal.json`; fatal `app-error.*.log` entries; data directory writability and free space. Findings carry a stable category and evidence path; preflight never writes.
4. **Verify startup first.** A working installation needs no repair. After preflight, a running app is accepted immediately; a closed app is launched once through `--executable` (or the platform install) and must stay alive for the probe window without new fatal log entries. Either way the session ends `healthy` before any model call, backup, or repair, and the UI offers an explicit check-and-repair-anyway action. A launch from the startup-failure dialog passes `--skip-boot-check`, because replaying the same failure cannot prove health.

### Phase 2 — provider, model, and agent readiness

Read-only queries against `user_provider`, `user_model`, `preference`, and `endpoint_configs`:

- enabled providers with a usable key; effective base URL from the user endpoint override, then the embedded provider registry;
- enabled chat models with capabilities, context window, price, and whether user-added;
- the user's default model.

Ranking keeps the existing order: default → function-calling capability → price → non-user-added → provider order. Validation proves the endpoint can run the agent, not just chat: one `POST /chat/completions` with a forced `report_ready` tool and `tool_choice` naming it. Success requires a matching tool call; 401/403 marks the provider dead and skips its remaining models; any other failure is reported verbatim (redacted) and the bounded chain continues. A model that cannot call tools is unusable for repair and is skipped. Prompt, model, and notice are shown in the UI; repair proceeds only after an explicit model choice.

### Phase 3 — backup, risk gate, and the repair agent

Backup runs before the agent and is produced by the engine: `VACUUM INTO` for the database snapshot, then `Data`, `Runtime`, `Local Storage`, the newest logs, and `boot-config.json` according to `full`/`db`/`minimal`. The archive is written outside the data directory, its SHA-256 is recorded, and it is reopened and integrity-checked before the ledger leaves `backup`.

The UI then shows the exact repaired scope, that the agent can modify the database and files inside the user data directory, that the backup is the recovery path, and that the risk is the user's. Repair starts only after the user types the confirmation; reduced backup modes require a second confirmation.

The agent is an in-process Go tool-calling loop against the selected provider, not an external binary. Its tools are engine methods with fixed schemas:

| Tool | Scope |
|---|---|
| `list_files`, `read_file` | user data dir and session dir only; size and truncation caps; secret redaction |
| `search_logs` | Cherry Studio log files; bounded matches |
| `sqlite_read` | one `SELECT`/`PRAGMA`/`WITH` statement on a read-only snapshot; row cap; credential columns redacted |
| `sqlite_exec` | sandbox database copy only; every statement journaled |
| `write_sandbox_file` | sandbox directory only |
| `commit_fix` | engine applies the tested sandbox database and file set to the live data dir after the user confirms in the UI; `quick_check` gates the swap |
| `finish` | summary and evidence list |

There is no shell tool. A repair that needs commands the tool set does not express stops and reports what is missing. Paths are canonicalized and confined, SQL is single-statement, tool results are truncated, tool calls are capped (30) with an iteration limit, and provider rows never expose key values to the model. Every call, result summary, and engine decision is appended to `agent-trace.jsonl` in the session directory with secrets redacted.

Auto-switch survives the port: a failed model before any database change retries the next validated candidate (3 attempts); once the database changed, the run enters rollback instead of switching.

### Phase 4 — verification, rollback, cleanup

The ledger keeps `preflight → backup → running → succeeded/failed → rolled_back` with strict transitions, the preflight fingerprint, and the backup digest. After `commit_fix` and agent exit, the engine relaunches the app through the supplied executable, waits a bounded interval, and requires the process to stay alive with no new fatal log entry.

- Success: the report lists changes, model, backup path, and log evidence; cleanup of sandbox and session files requires the UI action, and the backup is retained by default.
- Failure: rollback only from `running`/`failed`; a changed database fingerprint restores into `quarantine-<ts>/` instead of overwriting; otherwise the backup database replaces the live one (with boot config restored), the app is relaunched, and the ledger becomes `rolled_back`.

### Local UI and server security

The service binds `127.0.0.1` on an ephemeral port and opens the default browser. Every `/api` request requires a 32-byte random token delivered in the URL fragment (removed from history by the page, kept in memory, sent as `Authorization: Bearer`). The server validates `Host` exactly, allows only the served origin (no CORS headers), rejects unknown methods, never logs the token, and serves static assets read-only. Events stream over SSE authenticated by the same header; the page uses `fetch` streaming rather than `EventSource`.

The UI is a hand-written HTML/CSS/JS page embedded with `go:embed`, following DESIGN.md tokens and localized in Chinese and English:

- step rail: diagnose → model → backup → repair → verify;
- findings with category and evidence, not raw dumps;
- model list with per-candidate validation result and cost notice;
- live activity as tool-call cards with one-line results, model prose collapsed by default (no chain-of-thought);
- risk gate with typed confirmation, blocked until the scope is acknowledged;
- result page with report, backup path, relaunch status, rollback and cleanup actions.

The server stops with the UI's Quit action, when the page has been disconnected past an idle timeout, or when the agent finishes and no action is pending. It never outlives its session silently.

### App integration and packaging

`doctorLauncher.ts` resolves the binary (`resources/doctor/cherry-studio-doctor[.exe]` packaged, `packages/doctor/bin/<platform>-<arch>/cherry-studio-doctor` in development), spawns it detached with `--parent-pid <pid> --skip-boot-check --user-data … --executable … --locale … --open`, and then the app exits as it does today. The button is hidden when the binary is missing. The Go process survives the exit, opens the browser, and waits for the parent PID before touching the database.

`before-pack.js` downloads the pinned release asset for the target (`packages/doctor/scripts/fetch-doctor.cjs`), verifies it against the release `checksums.txt`, and stages it under `out/doctor`; `electron-builder.yml` keeps `out/doctor → doctor` in `extraResources`. `@electron/osx-sign` signs the nested Mach-O binary under `Resources` with the rest of the bundle; the Windows nested `.exe` follows the same handling as other bundled tools. Packaging workflows no longer install Go; they need network access to GitHub Releases. Release macOS binaries are also signed with Developer ID and notarized when Apple secrets are configured, which covers standalone downloads.

No build downloads Crush, and no repair path downloads anything: the binary is self-contained.

## Alternatives considered

- Keep the TypeScript/Bun CLI and add a web UI: fastest path to a friendlier interface, but keeps Bun, the terminal launch, and a second runtime in the shipped payload; rejected because the service is being rebuilt anyway.
- Ship Crush inside the app and keep it as the agent: no runtime download, but a ~105 MB third-party binary, FSL license review, TUI-oriented output, and no structured events; rejected in favor of an in-process agent whose tools we control.
- Embed a Go agent framework (ADK-Go, Eino, cagent): provides loops and tool schemas, but adds a framework dependency and abstraction we do not need for a fixed, narrow tool set. Revisit if the tool surface grows.
- Import Crush as a Go library: its internals are not a supported embedding API and still bring the license and size costs.
- Run the UI in an Electron window instead of the browser: makes the failing app responsible for its own recovery UI and keeps it alive while the database must be released; browser keeps the service independent of Electron.
- Speak stdio/JSON-RPC between Electron and the service instead of HTTP: safer than a port, but loses the standalone browser mode and the ability to continue verification after the app exits.
- Give the agent a shell tool behind confirmation: reproduces Crush's capability and its blast radius; deferred until a real repair class requires it.

## Acceptance criteria

- AC1 — The Doctor release builds one statically linked binary per supported target with `CGO_ENABLED=0`, embedding UI, prompt, and provider registry; running it requires no Node, Bun, `sqlite3`, or network download; the app downloads the matching asset and verifies its SHA-256 before staging. (verification: release workflow + packaging artifact, owner: build implementer)
- AC2 — User data resolution matches the existing contract (override, portable, boot-config relocation, platform default) and multiple database candidates are presented, never chosen silently. (verification: unit, owner: preflight implementer)
- AC3 — Preflight reports corrupt, zero-byte, WAL-orphan, migration-drift, restore-journal, fatal-log, read-only, and low-space findings with evidence paths, without writing. (verification: unit + fixture, owner: preflight implementer)
- AC4 — Provider and model discovery resolves base URLs and ranks candidates as before; no key value appears in the UI, trace, ledger, or report. (verification: unit, owner: discovery implementer)
- AC5 — Validation requires a forced `report_ready` tool call, skips a provider after 401/403, iterates a bounded chain, and reports each failure with a redacted reason. (verification: unit with mock server, owner: validation implementer)
- AC6 — Each backup mode produces a consistent snapshot, records its digest, reopens and integrity-checks the archive, and blocks repair on failure. (verification: unit, owner: backup implementer)
- AC7 — Repair starts only after the typed risk confirmation (and a second for reduced backups), with the app process gone; the service waits for `--parent-pid` before opening the database read-write. (verification: integration, owner: run-gate implementer)
- AC8 — The agent uses only the documented tools, confined to allowed paths and databases, with secret redaction, call caps, and every action journaled; the model never receives credential values or arbitrary shell execution. (verification: unit + adversarial mock, owner: agent implementer)
- AC9 — `commit_fix` applies the tested sandbox database and files to live data only through the engine after confirmation, gated by `quick_check`, and is reversible from the verified backup. (verification: integration, owner: agent implementer)
- AC10 — A failed or interrupted repair, or a relaunch that stays dead or logs a new fatal entry, restores the backup and boot config, relaunches, and marks the ledger `rolled_back`; a changed fingerprint restores into quarantine instead of overwriting. (verification: unit + Electron fixture, owner: rollback implementer)
- AC11 — The HTTP server binds loopback only, requires the token on every API request, validates Host and Origin, sends no CORS headers, never logs the token, and stops on quit, idle disconnect, or session end. (verification: Go httptest + manual, owner: server implementer)
- AC12 — The UI presents steps, findings, model choice, live tool activity, the risk gate, and the result with rollback/cleanup in Chinese and English, without a terminal and without exposing model chain-of-thought. (verification: browser E2E, owner: UI implementer)
- AC13 — macOS packaging signs the staged binary with the app, Linux and Windows packages include it, and a packaged app completes an offline repair end to end. (verification: packaged artifact, owner: packaging implementer)
- AC14 — A fatal startup failure launches the detached service with parent/user-data/executable/locale, hides the action when the binary is absent, and the service works standalone when Electron cannot start. (verification: Electron fixture + standalone, owner: launcher implementer)
- AC15 — The TypeScript engine, Bun payload, Crush download, and Crush assets are removed; the package has one implementation, bilingual docs, and the Agent Note triplet passes the documentation gates. (verification: repo gates, owner: documentation implementer)
- AC16 — A working installation is recognized before any model, backup, or repair work: an app that is already running, or a closed app that stays alive through the probe window without new fatal log entries, ends the session `healthy`; continuing requires an explicit UI action that bypasses the probe, and a launch from the startup-failure dialog skips the probe. (verification: Go unit + browser E2E + standalone binary, owner: startup-check implementer)

## Risks

- The in-process agent is less capable than Crush for open-ended repair. Mitigation: deterministic diagnostics, a fixed tool set, sandbox rehearsal, engine-applied commits, and rollback; the tool surface can grow with evidence.
- Removing shell access makes some repairs impossible in v1. Mitigation: explicit "unsupported repair" reporting and session export for manual repair, rather than silently weakening the gate.
- Provider coverage is limited to OpenAI-compatible tool calling. Anthropic, Gemini, OAuth, IAM, and Cherry-managed providers cannot run the repair until an adapter exists; the UI says so instead of attempting an unvalidated repair.
- A local HTTP service that can modify user data is an attack surface. Loopback binding, a per-launch token, Host/Origin checks, no CORS, and no token logging reduce it, but local malware with the user's privileges is out of scope.
- The browser surface outlives the app, so a stale tab can act on a later session only if it still holds that session's token; tokens never persist and the server exits on idle.
- The Doctor repository adds a second project and release cadence: its Go toolchain, cross-compilation matrix, checksums, signing verification, and `modernc.org/sqlite` behavior (WAL, `VACUUM INTO`) must be proven on all supported targets, and packaging now depends on network access to the release. Docker-free cross-compilation is a build feature, not a tested runtime guarantee, until packaging ACs pass.
- The custom archive writer is replaced by Go's tar/gzip. Existing backups from the TypeScript tool must remain readable; a compatibility fixture is required.
- Verification relaunches the user's app and therefore writes to the live data directory after repair; a fatal regression is caught only after that boot. The backup and fingerprint guard bound the damage.
- The startup probe launches the real app when it is closed; a healthy instance then stays running and the user sees it open. Proceeding from `healthy` bypasses this probe deliberately.
- A queued model retry after the agent has changed the database is unsafe; the existing rule (switch only before changes, otherwise roll back) must be preserved under the new agent loop.
