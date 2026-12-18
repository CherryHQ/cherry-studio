# Agent Note: Bound OpenClaw gateway output and report crashes after startup

Status: implemented

English | [中文](2026-12-01-openclaw-gateway-output-tail.zh.md)

## Problem

The gateway's stdout and stderr listeners appended every chunk to two strings for the whole life of the process, although only startup diagnostics read them. A long-running gateway grew main-process memory without bound. A gateway that crashed after becoming healthy left no cause in the log: the periodic health probe only marked it stopped. A gateway that missed the startup deadline kept running after the start was reported as failed.

## Decision

Keep the last 4 KiB of each stream for the whole process life with `createOutputTail`. Startup failures still report the first five lines of the kept output. After the gateway becomes healthy, an exit that Cherry did not request logs a warning with the exit code, signal, and redacted tails. The warning is emitted on `close`, so the final stderr lines have arrived. Stop and service shutdown mark the process as stopping before terminating it. A startup timeout terminates the process tree before reporting the timeout; a failed kill is logged and the timeout error is kept.

## Alternatives considered

- Capturing only during startup, then detaching and draining the pipes, bounds memory but leaves a later crash without a cause.
- Keeping the head of the output fits startup failures but drops the lines that explain a later crash. Puppeteer and Playwright keep a bounded recent buffer for the life of the browser process.
- Telling an intentional stop from a crash by exit code fails on Windows, where `taskkill /F` also exits with code 1.

## Consequences

Each gateway retains at most about 8 KiB of output. Startup output longer than 4 KiB loses its beginning, so the startup diagnostic starts from the kept tail. If a descendant process keeps the pipes open, the crash warning waits until it exits.

## Verification

- Regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts -t "exits on its own"`: a healthy gateway that crashes logs its last stderr line and keeps under 16 KiB of stdout after 1.6 MB of output.
- Regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts -t "Cherry stopped"`: stopping the gateway does not log an unexpected exit.
- Regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts -t "never became healthy"`: a startup timeout terminates the process tree and keeps the timeout error when the kill fails.
- Regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts -t "crashes before becoming healthy"`: a startup crash still reports its stderr line.
