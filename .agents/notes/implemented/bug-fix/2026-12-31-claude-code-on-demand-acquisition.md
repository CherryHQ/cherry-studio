# Agent Note: Acquire the managed Claude Code runtime on demand

Status: implemented

English | [中文](2026-12-31-claude-code-on-demand-acquisition.zh.md)

## Problem

In [#31308](https://github.com/CherryHQ/cherry-studio/issues/31308), a fresh or upgraded profile downloads the managed Claude Code runtime during startup even when no Claude Code agent is used. `ClaudeCodeBinaryService.onAllReady()` calls `ensure()`, which can create staging directories, geolocate the download region, and fetch the pinned CLI. An existing test explicitly expects this eager acquisition.

## Decision

Remove the service's startup acquisition hook. Session validation still awaits `ensureExecutable()`, and the Claude Code composer and runtime actions retain their existing `ensure` and explicit `retry` requests. Status inspection remains read-only.

Older runtime versions are cleaned by the existing successful installation and already-installed `ensure()` paths. Startup alone no longer initiates that cleanup. The service retains shutdown cancellation for any acquisition started on demand.

## Alternatives considered

- A preference adds state and user interface for an acquisition path that already has demand-driven callers.
- Detecting configured Claude Code agents at startup would still download before an agent is used.
- Keeping startup cleanup as a separate hook would retain disk mutations for an unused runtime. The existing demand-driven cleanup is sufficient for this repair.

## Consequences

A profile that does not use Claude Code avoids this runtime's startup acquisition and region lookup. First use can wait for installation, and installed older versions can remain until the next explicit acquisition. Existing integrity checks, concurrent download sharing, retry behavior, and installed-runtime reuse remain in the same service.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeBinaryService.test.ts src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeRuntimeDriver.validateSession.test.ts src/main/services/cliHost/__tests__/CodeCliService.test.ts src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts` passed 230 tests, including startup without staging or network side effects and subsequent explicit installation. The new startup assertion failed with `downloading` on the baseline and passes with `missing` after removal of the hook.
- Regression — `pnpm test:renderer src/renderer/pages/agents/__tests__/ClaudeCodeDownloadStatus.test.tsx src/renderer/pages/agents/__tests__/AgentComposerSlot.test.tsx` passed 9 tests covering the consumer's download and retry controls.
- Regression — Two isolated macOS Electron runs used the same offline tarball and fixed-region fixtures. The baseline attempted both registry sources at startup and reached a network error. The candidate stayed missing with no acquisition attempt, then explicit ensure and retry each started acquisition. No production CLI was downloaded or run.
