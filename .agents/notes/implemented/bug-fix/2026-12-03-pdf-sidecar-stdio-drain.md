# Agent Note: Bound PDF sidecar output draining after exit

Status: implemented

English | [中文](2026-12-03-pdf-sidecar-stdio-drain.zh.md)

## Problem

PDF translation settled on the BabelDOC child process's `close` event. A descendant that inherits the output pipes can keep them open after the direct child exits. The job can then remain in progress with its temporary files and gateway credential still held. A local Node subprocess reproduced the gap between `exit` and `close` with an inherited pipe. The original Windows report does not identify the direct child's PID or event sequence. [Issue #22936](https://github.com/CherryHQ/cherry-studio/issues/22936) · [Node child-process events](https://nodejs.org/api/child_process.html#event-close)

## Decision

Start a one-second output drain window on `exit`. If `close` arrives first, settle immediately with the collected terminal event and stderr. At the deadline, settle from the recorded exit status and output received so far, and release the local stdout and stderr handles. Use the same terminal rules for cancellation, sidecar errors and successful completion in both cases.

## Alternatives considered

- Settle immediately on `exit`. Output already written may still be buffered, including the terminal JSON line and useful stderr.
- Set a timeout for the entire translation. This would bound unrelated phases and could stop legitimate long documents before the sidecar exits.

## Consequences

The deadline applies after the direct child exits. Late output after the deadline may be omitted from diagnostics. Normal job cleanup revokes the temporary gateway credential and removes temporary output. Releasing the local pipes does not guarantee that every descendant has stopped.

## Verification

- Regression — `vitest run --project main src/main/services/__tests__/PdfTranslationService.test.ts src/main/ipc/handlers/__tests__/translate.test.ts`: the service fixture emits `exit` without `close` and verifies failure and cleanup before a late `close`. Existing tests exercise normal success, failures and cancellation. The Windows reporter's exact setup remains unverified.
