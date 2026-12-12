---
description: Linux packaging flow using pinned better-sqlite3 prebuilds, with build commands and prebuild update steps
sources:
  - scripts/linux-native
---

# Linux Packaging

Linux packages use x64 and ARM64 `better-sqlite3` prebuilds from the pinned
[`CherryHQ/cherry-studio-better-sqlite3`](https://github.com/CherryHQ/cherry-studio-better-sqlite3) GitHub Release.

## Build

```bash
# Build both architectures
pnpm build:linux

# Build one architecture
pnpm build:linux:x64
pnpm build:linux:arm64
```

The first build downloads the pinned `better-sqlite3` prebuild into the Git-ignored
`scripts/linux-native/prebuilt/` cache. Linux packaging builds `external-app.node` in the
`almalinux:8-minimal` Docker image with `gcc-toolset-11` and needs QEMU when targeting a different architecture.

## Packaging Flow

1. `beforePack` downloads the target `better-sqlite3` prebuild, verifies its pinned Release checksum,
   and builds `external-app.node`.
2. electron-builder performs its normal native dependency rebuild.
3. `afterPack` verifies the Electron ABI, module version, ELF architecture, checksum, and maximum
   GLIBC/GLIBCXX/CXXABI requirements before replacing the packaged `better_sqlite3.node`.
4. `afterPack` checks that `external-app.node` is present in the unpacked ASAR resources, matches the
   target ELF architecture, and requires at most GLIBC 2.28, GLIBCXX 3.4.25, and CXXABI 1.3.11.

A missing, stale, or incompatible artifact stops packaging.

## Updating the Prebuild

When Electron or `better-sqlite3` changes:

1. Publish a verified Release from the prebuild repository.
2. Update `scripts/linux-native/release.json` with the exact tag, filenames, metadata, and SHA-256 values.

Never point application builds at a floating `latest` Release.
