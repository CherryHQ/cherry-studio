# Agent Note: Keep a manually started OpenClaw gateway running

Status: implemented

English | [中文](2026-11-28-openclaw-manual-gateway.zh.md)

## Problem

Opening Agent Services can start an ACP discovery check against the OpenClaw gateway. Releasing its lease used to stop the gateway even when the user had started it for the WebUI.

In the [Windows desktop regression](https://github.com/CherryHQ/cherry-studio/actions/runs/47907332790/job/146940224229), opening the WebUI for a healthy gateway ran config validation again. That subprocess timed out before the dashboard could open.

In the [macOS desktop regression](https://github.com/CherryHQ/cherry-studio/actions/runs/47921745956/job/146990645092), a health probe reported the gateway as stopped while Cherry still owned the process. The stop control disappeared after the dashboard closed.

## Decision

Record an explicit start on the gateway process. ACP leases reuse that process and leave it running when the last lease closes.

When Cherry still owns a healthy gateway on the requested port with the requested model selection, retain that process directly. Validate the configuration on the normal start path, including when the selection changes and the process needs replacing.

Keep **Stop service** available while Cherry owns the process. The health status still determines whether the WebUI can open.

## Alternatives considered

- Skipping the settings probe would still leave the same shutdown behavior when a chat session releases its lease.
- Extending the config validation deadline would still run a startup check before opening the dashboard of a healthy process.

## Consequences

Gateways started for ACP sessions still stop after the last lease. Users can end an explicitly started gateway through **Stop service**. The record clears when the process exits.

## Verification

- Regression — `pnpm test:main src/main/services/__tests__/OpenClawService.test.ts`: the ACP lease closes while the explicitly started process stays alive, and an explicit stop ends it.
- Regression — the same suite requests to retain a healthy gateway while preflight is unavailable. The original process remains running after its ACP lease closes.
- Regression — `pnpm test:renderer src/renderer/pages/code/__tests__/CodeCliPage.test.tsx` verifies that an owned gateway can still be stopped after a failed health probe.
