# Agent Note: Use the server reasoning default for custom chat probes

Status: implemented

English | [中文](2026-12-01-compatible-model-health-probe.zh.md)

## Problem

The health check explicitly requests reasoning effort `none`. Some custom Chat Completions servers reject that value, as reported in [#23430](https://github.com/CherryHQ/cherry-studio/issues/23430), even when they can generate text with their default effort.

## Decision

For a Chat Completions endpoint without a registered provider preset, both text probe modes use the server default. The existing parameter pipeline omits the effort field for a generic compatible endpoint. Probes for registered presets and other protocols keep the explicit effort.

## Alternatives considered

- Retry the rejected probe without an effort. The extra request would count against the total deadline and give a misleading latency measurement.

## Consequences

A custom Chat Completions server can use its own effort tiers. Probe latency can include time spent reasoning when that server enables reasoning by default.

## Verification

- Regression — `AiService.test.ts` covers the streaming and non-streaming probe branches for custom and registered providers. `buildAgentParams.test.ts` captures the generic adapter's request body with no `reasoning_effort`.
