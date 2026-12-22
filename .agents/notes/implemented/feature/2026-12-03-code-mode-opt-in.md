# Agent Note: Opt-in Code Mode for assistants

Status: implemented

English | [中文](2026-12-03-code-mode-opt-in.zh.md)

## Problem

Issue #25379 reports that every agent turn loads full tool/MCP definitions and full tool results into context, exhausting small context windows on local models (OVMS/llama.cpp). The request is an opt-in Code Mode that chains multiple tool calls from generated code so only the final filtered output returns to context, while existing per-tool approval rules still apply.

## Decision

Assistants carry an opt-in `settings.enableCodeMode` (default `false`, optional in `AssistantSettingsSchema` so existing rows parse without migration). When enabled on a non-empty tool selection, `applyDeferExposition` forces deferral of every `auto` tool except `generate_image` (whose direct part carries inline preview and export, and which nested execution refuses) and additionally injects `tool_exec` alongside `tool_search` / `tool_inspect` / `tool_invoke`; when nothing is deferred it injects only `tool_exec`. The deferred-tools system prompt gains a `tool_exec` usage item teaching single-cell chaining (`tools.invoke`, `parallel`/`settle`, explicit `return`; intermediate tool results stay in the cell, but the return value and captured logs re-enter context). Approval-gated tools stay `defer: 'never'`, remain inline, and are refused inside `tool_exec` / `tool_invoke` with a steer-to-direct-call error; `render_ui` is refused nested for the same direct-part reason.

## Alternatives considered

- Enable `tool_exec` by default. Rejected: the worker-thread sandbox runs model-authored code with full registry access, a privilege surface the default path deliberately avoids.
- Build a separate session-persistent REPL plus background `poll` tool in this change. Deferred: the product decision on #25379 tracks the opt-in surface on top of #21313's native tool-search plus Code Mode path once it lands; this change delivers the single-cell opt-in on the current architecture without duplicating that path.
- Force deferral for `never` tools too. Rejected: deferring an approval-gated tool would drop the SDK's native approval gate, so `never` entries (including force-prompt MCP tools) are never deferred even with Code Mode on.

## Consequences

With Code Mode off, exposition, prompts, and privilege surface are unchanged. With Code Mode on, small tool pools that would otherwise inline now expose the search plus exec path, and the model is instructed to prefer `tool_exec` for fan-out, filtering, and conditional flows. `tool_exec` keeps its 60s timeout, abort propagation, and approval refusal; child calls execute through the request-scoped registry so `applies()` scope is preserved, receive a request-context signal combining request and cell cancellation, and have trusted terminal failures captured on the host and re-branded onto the outer output so loop termination still stops.

## Verification

- AC1 — `shouldDefer.test.ts` checks `forceDeferAuto` defers a tiny auto pool and never defers `never` entries: `pnpm vitest run src/main/ai/tools/adapters/aiSdk/exposition/__tests__/shouldDefer.test.ts` passed.
- AC2 — `applyDeferExposition.test.ts` checks Code Mode injects `tool_exec` with forced defer, only `tool_exec` when nothing is deferred, and never injects by default: `pnpm vitest run src/main/ai/tools/adapters/aiSdk/exposition/__tests__/applyDeferExposition.test.ts` passed.
- AC3 — `assembleSystemPrompt.test.ts` checks `tool_exec` is advertised only when exposed and the approval line is present: `pnpm vitest run src/main/ai/runtime/aiSdk/params/__tests__/assembleSystemPrompt.test.ts` passed.
- AC4 — `assistantForm.test.ts` checks the form defaults Code Mode off, round-trips an explicit opt-in, and emits only the switch on toggle: `pnpm vitest run src/renderer/utils/resourceCatalog/__tests__/assistantForm.test.ts` passed.
- Regression — `pnpm vitest run src/main/ai/tools/adapters/aiSdk/meta/exec/__tests__/runtime.test.ts src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` passed; `pnpm run typecheck:node`, `pnpm run typecheck:web`, `pnpm i18n:check`, `pnpm docs:check`, `pnpm format:check` passed; targeted `oxlint`/`eslint` on changed files passed.
