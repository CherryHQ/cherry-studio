# Agent Note: Use the server reasoning default for custom chat probes

Status: implemented

English | [中文](2026-12-01-compatible-model-health-probe.zh.md)

## Problem

The health check explicitly requests reasoning effort `none`. Some custom Chat Completions servers reject that value, as reported in [#23430](https://github.com/CherryHQ/cherry-studio/issues/23430), even when they can generate text with their default effort.

## Decision

For a Chat Completions endpoint without a registered provider preset, both text probe modes omit the reasoning-effort selection. The assistant-less parameter pipeline then leaves `reasoning_effort` out, including when the model has a saved default tier. This covers the implicit generic Chat Completions route when endpoint selectors are unset. A persisted `presetProviderId: null` identifies a custom provider even if its ID matches a registry entry. Probes for registered presets and other protocols keep the explicit effort.

## Alternatives considered

- Retry the rejected probe without an effort. The extra request would count against the total deadline and give a misleading latency measurement.

## Consequences

A custom Chat Completions server can use its own effort tiers. Probe latency can include time spent reasoning when that server enables reasoning by default.

## Verification

- Regression — `AiService.compatibleHealthProbe.test.ts` uses production SQLite migrations, public provider/model projection, production configuration and parameter builders, and matching SDK adapters to capture both probe modes for implicit routes, custom ID collisions, saved tiers, and preset defaults/aliases. It also verifies seeded presets retain their associations.
- Regression — `buildAgentParams.test.ts` captures omission and explicit-effort serialization with the production adapter namespace; the positive control catches a capture adapter that ignores populated options.
