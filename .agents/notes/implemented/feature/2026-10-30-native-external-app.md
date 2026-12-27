# Agent Note: Native file association discovery

Status: implemented

English | [中文](2026-10-30-native-external-app.zh.md)

## Problem

File open menus enumerate a fixed editor list, so installed applications associated with a file are missing. Protocol registration does not establish file compatibility.

## Decision

Compile a Node-API addon per platform under `native/external-app/`, without a workspace package. Keep TypeScript loading and policy in `src/main/services/externalApp/`. The user approved this ownership and implementation direction in the development conversation.

Use NSWorkspace on macOS, Shell association handlers on Windows, and GIO on Linux for both discovery and launching. Call asynchronous Node-API functions from Main; discovery and launching execute off the JavaScript thread. Return opaque application IDs to the renderer; re-enumerate before launching. Preserve per-file default metadata, distinct installations, and the existing directory targets. Dangerous extensions retain only controlled editors and the file manager. Discovery failures retain default-open and reveal actions without inventing compatibility.

Return application icons as PNG data URLs using NSWorkspace, Windows Shell resources/AppsFolder with WIC, and Linux GTK theme lookup with GdkPixbuf. Linux icon resolution runs on the host's main thread and reuses its loaded GTK 3 or GTK 4 library; linking a different GTK major version can crash Electron. Icon failures preserve the application and its launch action.

## Alternatives considered

- A larger hardcoded application catalog still misses associations and advertises unsupported files.
- A workspace package adds an independent JavaScript build and exports without another consumer.
- Parsing registry commands or desktop Exec fields duplicates platform launch semantics.

## Verification

- AC1 — `src/main/services/externalApp/ExternalAppService.ts` and `src/main/services/externalApp/nativeApplication.ts` enumerate, deduplicate, and preserve per-file default metadata and distinct installations; covered by `src/main/services/externalApp/__tests__/ExternalAppService.test.ts`.
- AC2 — `src/main/services/externalApp/ExternalAppService.ts` returns opaque application IDs and re-enumerates before launching via platform APIs to block stale/forged IDs; covered by `src/main/services/externalApp/__tests__/ExternalAppService.test.ts`.
- AC3 — `src/main/services/externalApp/ExternalAppService.ts` preserves controlled-editor restrictions for dangerous extensions and existing directory targets; covered by `src/main/services/externalApp/__tests__/ExternalAppService.test.ts`.
- AC4 — `native/external-app/build.cjs`, `native/external-app/linux/Dockerfile`, `scripts/linux-native/compat.js`, and `scripts/packaging/after-pack.js` build and unpack the per-platform Node-API addon (including glibc 2.28 AlmaLinux 8 compatibility, PR #27102); covered by `scripts/__tests__/linux-native.test.ts`.
- AC5 — Platform native backends live under `native/external-app/darwin/`, `native/external-app/win32/`, and `native/external-app/linux/` with smoke harnesses `native/external-app/smoke.cjs` and `native/external-app/electron-smoke.cjs`.
- AC6 — PNG data-URL icon resolution and graceful fallback on missing icons are implemented in `native/external-app/` and `src/main/services/externalApp/ExternalAppService.ts`, covered by `src/main/services/externalApp/__tests__/ExternalAppService.test.ts`.

## Consequences

System registrations describe declared support, not parsing correctness. Linux enumeration follows the current desktop's XDG registrations and visibility rules. Build hosts need platform SDKs; Linux release artifacts build in AlmaLinux 8 containers (aligned with the glibc 2.28 baseline) with QEMU for foreign architectures. Native crashes affect the hosting process. Native launch success does not prove that the destination application rendered the document. Keep the note proposed until platform and packaged acceptance are complete.
