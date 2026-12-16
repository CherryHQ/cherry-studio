# Agent Note: Keep Claude Code deferred MCP tools reachable through ToolSearch

Status: implemented

English | [中文](2026-12-16-claude-code-tool-search-loader.zh.md)

## Problem

Claude Code agent sessions forced `ENABLE_TOOL_SEARCH=auto` and blocked every override, so a user-level `false` never reached the SDK subprocess. When the SDK deferred MCP tools, the `ToolSearch` loader went through the normal approval path instead of being pre-approved, and an explicit `ToolSearch` disable was ignored. A deferred session could therefore name `ToolSearch` as the loader while no usable loader existed, leaving every deferred MCP tool unreachable with no user-side remedy (#26728).

## Decision

Resolve `ENABLE_TOOL_SEARCH` as explicit agent `env_vars` > valid login-shell value > Cherry `auto` default. Accepted values are `true`, `false`, `auto`, and `auto:<percent>` (case-insensitive, surrounding whitespace ignored). An explicit empty string unsets the variable so the SDK default applies; an invalid non-empty value is ignored with a warning and the current value is kept.

Pre-approve the loader: `ToolSearch` is in `allowedTools` unless disallowed, and `canUseTool` allows it immediately after the disabled check. It only fetches tool schemas and performs no workspace, network, or side-effecting work.

Honor an explicit `ToolSearch` disable in `disallowedTools`. The session warmup forces upfront tools by setting `ENABLE_TOOL_SEARCH=false` (not deleting: CLI 2.1.311 defaults to enabled when absent) when the connection model rejects dynamically-loaded declarations or when `disallowedTools` contains `ToolSearch`, preserving the loader-or-upfront invariant and an explicit `false` through routing.

## Alternatives considered

- Keep `ENABLE_TOOL_SEARCH` blocked: leaves no user remedy when deferral breaks, which is the reported failure.
- Force upfront tools for every session: discards the SDK `auto` threshold and pays full schema cost on every turn for large MCP sets.
- Add a Settings UI toggle now: deferred until the env escape hatch proves insufficient; the toggle would duplicate the same precedence.

## Consequences

A user can set `ENABLE_TOOL_SEARCH=false` on one agent (or OS-wide) to load all tool definitions upfront when deferral misbehaves. Otherwise sessions keep `auto` behavior with a pre-approved loader that never prompts. Disabling `ToolSearch` explicitly disables deferral rather than producing deferred tools without a loader. Model-incompatible routes keep the existing upfront fallback.

## Verification

- Regression — `pnpm vitest run src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/main/ai/tools/adapters/claudeCode/__tests__/toolConditions.test.ts src/main/ai/tools/adapters/claudeCode/__tests__/agentTools.test.ts`: covers `auto` default, login-shell and agent overrides, invalid/empty handling, `ToolSearch` pre-approval and disable, and upfront fallback when the loader is disabled.
- Regression — `pnpm vitest run src/main/services/localRuntime/__tests__/launch.test.ts`: scheduled Claude launch still strips managed `ENABLE_TOOL_SEARCH` from the terminal environment.
- Regression — `pnpm typecheck:node`: node project typechecks clean.
- Regression — `pnpm exec oxlint --deny-warnings <touched files>`: lint clean.
