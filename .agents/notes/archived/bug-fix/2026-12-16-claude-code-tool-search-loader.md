# Agent Note: Honor Claude Code tool-search environment overrides

Status: implemented

English | [中文](2026-12-16-claude-code-tool-search-loader.zh.md)

## Problem

Claude Code agent sessions forced `ENABLE_TOOL_SEARCH=auto` and blocked every override, so a user-level `false` never reached the SDK subprocess. Issue #26728 reports unreachable deferred MCP tools; the forced environment value prevented users from disabling deferral as a workaround. The original Windows/provider failure has not been reproduced.

## Decision

Resolve `ENABLE_TOOL_SEARCH` as explicit agent `env_vars` > valid login-shell value > Cherry `auto` default. Accepted values are `true`, `false`, `auto`, and `auto:<percent>` (case-insensitive, surrounding whitespace ignored). An explicit empty string unsets the variable so the SDK default applies; an invalid non-empty value is ignored with a warning and the current value is kept.

The session warmup sets `ENABLE_TOOL_SEARCH=false` when the connection model rejects dynamically-loaded declarations. Deleting the variable is insufficient: the tested CLI 2.1.311 still enables search when it is absent. Compatible routes preserve the resolved environment value.

ToolSearch injection, schema loading, and loader permissions remain SDK-owned. Protocol black-box probes with SDK 0.3.311 / CLI 2.1.311 loaded and called deferred MCP tools without a ToolSearch allow rule; even a denying host permission callback did not receive ToolSearch. Disallowing the loader at the SDK boundary already produced upfront schemas. These observations do not justify Cherry-specific loader approval or an additional disabled-loader fallback.

## Alternatives considered

- Keep `ENABLE_TOOL_SEARCH` blocked: prevents users from disabling deferral when their provider or session cannot use it.
- Force upfront tools for every session: discards the SDK `auto` threshold and pays full schema cost on every turn for large MCP sets.
- Add a Settings UI toggle now: deferred until the env escape hatch proves insufficient; the toggle would duplicate the same precedence.

## Consequences

A user can set `ENABLE_TOOL_SEARCH=false` on one agent (or in the login-shell environment) to load tool definitions upfront. Other sessions retain the SDK's `auto` behavior. Model-incompatible routes explicitly disable search. This provides a configuration remedy without claiming to establish or fix the original missing-loader root cause.

## Verification

- Regression — `pnpm exec vitest run src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/main/ai/tools/adapters/claudeCode/__tests__/toolConditions.test.ts src/main/ai/tools/adapters/claudeCode/__tests__/agentTools.test.ts src/main/services/localRuntime/__tests__/launch.test.ts`: covers environment defaults and overrides, invalid/empty handling, model-incompatible upfront loading, existing tool policies, and scheduled launch environment isolation.
- Regression — Protocol black-box probes on macOS with SDK 0.3.311 / CLI 2.1.311: real stdio MCP servers and captured Messages requests verify deferred loading without loader pre-approval, upfront schemas with explicit `false`, and SDK fallback when ToolSearch is disallowed. Model replies and token counts came from a local fixture; Windows, the Cherry gateway, and the original provider remain unverified.
