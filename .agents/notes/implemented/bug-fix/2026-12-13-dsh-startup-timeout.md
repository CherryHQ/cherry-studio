# Agent Note: Allow slow DeepSeek Harness WebUI starts

Status: implemented

English | [中文](2026-12-13-dsh-startup-timeout.zh.md)

## Problem

The 30-second startup deadline cancelled healthy WebUI launches on Windows. The slowest measured launch reported ready at 96.8 seconds and started successfully with a 180-second deadline. [Issue #23820](https://github.com/CherryHQ/cherry-studio/issues/23820#issuecomment-6825952583)

## Decision

Use a 180-second default and read `CHERRY_DSH_START_TIMEOUT_MS` from the resolved runtime environment. The default covers the reported slow start and leaves time for the HTTP readiness check. The override must be a whole number of milliseconds within Node.js's timer range. See [Local Agent Runtime](../../../../docs/dev/references/ai/local-agent-runtime.md).

## Alternatives considered

- A settings field would make the override easier to discover and add a persisted preference for a machine-specific runtime issue.
- A higher fixed limit would help the reported machines and leave other users dependent on a new build if they needed more time.
- An adaptive timeout would require a reliable estimate before the first launch completes.

## Consequences

Healthy launches return as soon as the readiness check succeeds. A silent process can take up to three minutes to time out with the default. Quitting Cherry Studio cancels a pending startup. Changing the environment override requires restarting Cherry Studio.

## Verification

- Regression — `DeepSeekHarnessService.test.ts` simulates readiness at 97 seconds and checks the default deadline, the environment override, invalid values, and cleanup after a timeout.
