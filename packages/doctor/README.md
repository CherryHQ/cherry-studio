# @cherrystudio/doctor

Packaging glue for the Cherry Studio Doctor repair service. The service itself lives in [CherryHQ/cherry-studio-doctor](https://github.com/CherryHQ/cherry-studio-doctor) — source, tests, release workflow, and the bilingual repair guide. This package downloads a published release binary and stages it where the Electron launcher and installer expect it.

## Fetching a binary

```sh
pnpm --filter @cherrystudio/doctor fetch
```

Downloads the release asset for the current platform/arch, verifies its SHA-256 against the release `checksums.txt`, and writes `bin/<platform>-<arch>/cherry-studio-doctor[.exe]`, which the launcher uses in development.

To stage an arbitrary target:

```sh
node packages/doctor/scripts/fetch-doctor.cjs --platform darwin --arch arm64 --out /tmp/doctor
```

Supported targets: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64` (`linuxmusl` maps to `linux`).

The pinned release version is `DEFAULT_VERSION` in [scripts/fetch-doctor.cjs](scripts/fetch-doctor.cjs). Override it with `CHERRY_DOCTOR_VERSION` when testing an unreleased build.

## Packaging

`scripts/packaging/before-pack.js` calls `fetch-doctor.cjs` for the packaging target and writes `out/doctor/cherry-studio-doctor[.exe]`; `electron-builder.yml` copies `out/doctor` to `resources/doctor`. The launcher resolves it as `resources/doctor/cherry-studio-doctor[.exe]` and spawns it detached with `--parent-pid`. Set `CHERRY_DOCTOR_SKIP=1` to omit the binary from a one-off build.

Packaging no longer needs a Go toolchain; it only needs network access to GitHub Releases.
