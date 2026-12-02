# @cherrystudio/doctor

Repair tooling for a Cherry Studio installation that cannot start. It runs outside Electron, so it works when the app, the boot dialog, and the in-app Doctor cannot.

The user-facing guide is [docs/repair-guide.md](docs/repair-guide.md) (English) and [docs/repair-guide.zh.md](docs/repair-guide.zh.md).

## What it does

1. Locates the user data directory (flag, portable install, `~/.cherrystudio/boot-config.json`, platform default) and the SQLite database.
2. Runs a read-only preflight: `quick_check`, migration table, restore journal, fatal log entries, writability, free space.
3. Reads enabled providers, API keys, models, and endpoint overrides from the database; resolves missing base URLs from the bundled provider registry and ranks candidates.
4. Validates the selected model with a one-token `OK_CHECK` chat completion, trying a bounded candidate chain.
5. Creates a verified archive before anything is changed (`full`, `db`, or `minimal`), records its SHA-256 in a ledger, then asks for an explicit risk acknowledgment.
6. Downloads the pinned Crush release, verifies its checksum, and runs it with `-yy`, packaged prompts and skills, and a temporary provider config, with the user data directory as the working directory.
7. Relaunches Cherry Studio and requires it to stay alive without new fatal log entries. On failure, restores the backup and relaunches; it refuses to overwrite a database whose identity changed since preflight.

## Usage

Hosted entrypoints (the base URL is baked in at release time and can be overridden with `CHERRY_DOCTOR_BASE_URL`):

```sh
curl -fsSL https://cdn.cherry-ai.com/doctor/doctor.sh | sh
```

```powershell
irm https://cdn.cherry-ai.com/doctor/doctor.ps1 | iex
```

Options:

```
--user-data <path>   use this user data directory
--executable <path>  executable used to resolve boot-config relocation
--backup <mode>      full | db | minimal
--model <choice>     auto | manual | provider::model
--yes                skip informational confirmations
--locale <lang>      en | zh
--work-dir <path>    reuse a session directory (offers a pending rollback)
--skip-relaunch      skip boot verification (development only)
--keep-backup        never delete the backup in cleanup
```

The risk acknowledgment cannot be skipped with `--yes`.

## Build

```sh
pnpm --filter @cherrystudio/doctor build
pnpm test:pkg:doctor
```

`dist/doctor.mjs` is a single ESM bundle; `bun:sqlite` stays external because the shipped Bun provides it.

## Release archives

`scripts/assemble.cjs` produces one archive per target (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-arm64`, `win32-x64`) containing `doctor.mjs`, `bun`, the prompts and skills, the provider registry, and the shell entrypoints, plus `manifest.json` and `checksums.txt`:

```sh
node scripts/assemble.cjs --platform darwin --arch arm64 --out dist-release
```

Bun comes from `resources/binaries/<target>/`. Crush is not bundled: at repair time the doctor downloads the pinned 0.104.0 release asset from `charmbracelet/crush`, verifies it against the SHA-256 allowlist in `src/crush/download.ts`, extracts it under the session's `downloads/` directory, and reuses it for later attempts in that session. Publish the directory to the configured base URL. The entrypoints read `manifest.json`, verify the archive SHA-256, extract, and exec the bundled Bun.

App packaging stages the same payload into `out/doctor`, which `electron-builder` copies to `resources/doctor`. Set `CHERRY_DOCTOR_SKIP=1` to omit it from a one-off build.

## Security notes

- API keys are read only from the database, kept in memory, written only into the `0700` temporary Crush config, and redacted from the ledger and report.
- The repair agent runs with maximum permission (`-yy`). The backup is the recovery boundary; files outside it cannot be restored.
- Downloads require HTTPS and are pinned by SHA-256. The manifest itself is not signed yet.
