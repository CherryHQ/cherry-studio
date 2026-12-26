# Agent Note: Cached and concurrent release tool downloads

Status: implemented

English | [中文](2026-11-14-release-tool-downloads.zh.md)

## Problem

The [binary downloader](../../../../scripts/download-binaries.js) prepares mise, Bun, uv, ripgrep, and Windows MinGit. Development has a shared versioned cache, but `--packaging` writes into resources without using it. Tools download sequentially through synchronous curl subprocesses; pnpm store caching does not cover them.

First-attempt logs from [Release run 43434466816](https://github.com/CherryHQ/cherry-studio/actions/runs/43434466816) show fresh downloads for both Windows architectures and editions. Download-start through installation intervals total about 46 seconds per Windows job, including checksums, extraction, and publication. This single observation establishes repeated work, not a stable speedup or a network-only bottleneck.

This note owns tool archive reuse and download scheduling. The [release performance proposal](2026-11-13-release-build-performance.md) retains JS bundle, native ABI, release inventory, and signing/publication ownership.

## Decision

### Verified archive cache

Add an optional packaging asset cache outside the checkout. CI supplies a dedicated `RUNNER_TOOL_CACHE` directory; direct packaging without it remains supported. Keep development's shared versioned cache behavior unchanged.

Cache official assets by their pinned SHA-256, including bare executables. Recheck digests on reuse; remove corrupt entries and fetch again. Different digests cannot alias, while identical assets can share a blob across targets. Keep partial transfers outside the saved cache. Isolate staging between tools and concurrent invocations while preserving owner-specific resume. Publish only complete verified blobs; verify an entry already published by a peer before reuse. Copy or extract into private target output without writable hard links or packaged/signed-file writeback.

Preserve curl retries, resume, Range-refusal fallback, target selection, version markers written after installation, and release rejection of incomplete tool inventories. Cache failure retains the ordinary verified download path.

### Bounded network concurrency

Use Node's asynchronous subprocess API for curl, allowing at most three active tool downloads per invocation. Keep extraction synchronous initially to avoid competing Windows PowerShell extraction processes. Wrapping synchronous calls in promises does not provide network overlap.

Wait for all started work before failure reporting and final cleanup. Development retains optional-tool warnings; packaging still runs `verifyBundledBinaries` and rejects missing tools. Windows architectures remain sequential; USB signing is unchanged.

### Release and Preview integration

Prepare tools in an explicit step before packaging, using checked-out application code. Reject a source lacking the new interface during compatibility preflight, before expensive work; never supply application build code from the control workflow. Keep the packaging hook's preparation/verification fallback for direct electron-builder use.

Formal self-hosted Windows keeps original assets in its persistent local tool cache across checkouts and edition jobs. Each runner owns a separate directory. Hosted Release/Preview targets restore Actions caches keyed by format, target platform/architecture, and source download manifest digest, excluding edition and source commit. GitHub branch visibility restrictions still apply.

Global alone saves each target's hosted cache; CN restores only. Simultaneous cold misses may independently download without adding an edition dependency. Save complete verified assets after preparation, before later packaging/signing can fail. Do not save partial transfers.

Computer Use's locked npm platform packages, verified Linux SQLite cache, JS bundle transport, COS, signing, and publication approval remain outside this change.

### Delivery and evidence

Review the design and implementation together in one PR: original-asset caching, bounded concurrency, and workflow integration carry focused behavioral tests. Update the packaging README and the existing release runbook. Direct packaging without an explicit cache directory uses a checkout-scoped OS temporary cache; temporary storage may be evicted.

Distinguish cache state, transfer, verification, and extraction where measurable. Remote cold/warm runs require authorization; missing target execution remains unverified. Local fixtures cannot establish Windows speedup, USB signing validity, or installer startup. Keep the note proposed until all acceptance criteria have actual evidence.

Local evidence covers offline reuse, corruption repair, changed digests, real archive extraction, bounded HTTP requests, concurrent publication, curl resume/Range fallback, workflow cache ownership, and source-interface rejection. Remote Windows cold/warm execution remains unverified; AC6 is not complete, so this note remains proposed.

## Alternatives considered

- Cache final resources or signed output: reject because transport assets must remain independent of packaging mutation and signing.
- Reuse development's hard-linked output cache: defer because original assets have pinned digests and a smaller mutation boundary; development semantics need no change.
- Introduce COS, a custom HTTP downloader, or unrestricted concurrency: defer because curl already provides retries/resume and observed cost does not justify another transport or unbounded contention.
- Make every target wait for central prewarming: reject initially because distinct platform assets do not justify a new release dependency solely to avoid cold-cache duplicate downloads.

## Consequences

Restoring small assets may cost more than fetching them; report cache timings. Parallel transfers can contend for the runner's connection, and synchronous extraction can delay callbacks. Windows replacement and competing publishers need filesystem-specific proof. Asset versions consume disk; use existing runner maintenance and Actions eviction rather than adding a cleanup daemon. Frozen release sources need the interface before new workflows rely on it. Remote evidence may remain unavailable until separately authorized.

## Verification

- AC1 — `scripts/download-binaries.js` and `scripts/__tests__/packaging-tool-downloads.test.ts` verify offline cache reuse in fresh packaging directories, output mutation isolation, and digest-change cache misses.
- AC2 — `scripts/download-binaries.js` and `scripts/__tests__/packaging-tool-downloads.test.ts` verify corrupt-entry repair, Range-refusal fallback, isolated concurrent staging/publication, and zero download debris in packaged resources.
- AC3 — `scripts/download-binaries.js` and `scripts/__tests__/packaging-tool-downloads.test.ts` verify asynchronous curl downloads bounded to three concurrent transfers, full settlement before exit, and intact target files/version markers.
- AC4 — `scripts/download-binaries.js`, `scripts/release/prepare-tools.js`, and `scripts/__tests__/packaging-tool-downloads.test.ts` preserve direct packaging fallback, development shared cache, and `verifyBundledBinaries` release rejection of incomplete tool sets.
- AC5 — `.github/workflows/release-target.yml`, `.github/workflows/preview-release.yml`, `scripts/release/prepare-tools.js`, and `scripts/__tests__/release-tool-preparation.test.ts` verify exact-source preparation, compatibility preflight, sequential Windows packaging with local tool cache, and Global-only hosted cache writes.
- AC6 — `.github/workflows/release-target.yml`, `.github/workflows/preview-release.yml`, and `scripts/__tests__/release-tool-preparation.test.ts` save only complete verified assets after preparation and before packaging.
- AC7 — `scripts/packaging/README.md`, `docs/dev/contrib/release-workflow.md`, `docs/dev/references/binary-manager/README.md`, and `scripts/__tests__/release-tool-preparation.test.ts` keep documentation aligned with delivered tool caching and concurrency behavior.
