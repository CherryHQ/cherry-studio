# PR #26984 evidence (issue #26971)

Throwaway branch. Nothing here is part of the fix; it exists so the PR body can link
reproducible harnesses and VM screenshots instead of asserting "works on Windows".

## `harness.mjs`

`harness.mjs` is a single-file esbuild bundle of `harness-entry.ts` (the driver) with the
production `waitForMigrationResources` from `src/main/data/db/databaseUpgrade.ts` and stubs
for `@logger`, `@main/core/lifecycle`, `@shared/*`, `./applyMigrations`, `es-toolkit` and
`better-sqlite3` (the DB worker is not exercised). Both files are the ones actually run in
the VMs.

It takes a migrations directory as `argv[2]` and runs three cases against the real
function, using real timers and real file I/O:

| step | setup | expected |
|---|---|---|
| `ready` | journal already present | resolves immediately, 0 warnings |
| `late` | journal copied in after 800 ms | resolves after it appears, 1 warning |
| `missing` | never appears (`timeoutMs: 2000`) | rejects with the original `ENOENT`, journal path still in the message, 1 warning whose fields are `journalPath, resourcesPath, execPath, launchedByInstaller, code` |

Reproduce:

```sh
# any host with node >= 20, after downloading this folder plus a migrations dir
node harness.mjs <path-to>/migrations/sqlite-drizzle
```

## VM runs

- `linux-vm-harness.png` — cua Spaces `linux-vm` (Ubuntu 24.04 arm64, Node v24.21.0).
- `windows-11-vm-harness.png` — cua Spaces `win11` (Windows 11 arm64, Node v22.14.0), the
  platform the issue was reported on. The journal was fetched in the guest from
  `raw.githubusercontent.com/CherryHQ/cherry-studio` so the run uses the repository's own
  resource file, not a copy typed by hand.
