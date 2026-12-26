# Agent Note: Built-in ask_expert tool with a per-Agent expert model

Status: proposed

English | [中文](2026-10-30-ask-expert.zh.md)

## Problem

An Agent runs end-to-end on one executor model. A fast, low-cost model is the right default for routine tool loops, but a few high-leverage moments — committing to an architecture, escaping a repeated failure loop, or auditing whether work is complete — benefit from a stronger reviewer model. Running the stronger model for the entire session is expensive and unavailable to users whose executor provider does not bundle a second tier.

Anthropic's server-side advisor tool (#14170) was never implemented as a Cherry Studio feature, is Anthropic-only, and its early beta header expired (issue #16135). Users across arbitrary providers still have no built-in, provider-agnostic way to give an Agent an explicit stronger reviewer model for on-demand consultation.

## Proposal

Add a nullable per-Agent `expertModel` setting (`agent.expert_model` FK referencing `user_model(id)` with `ON DELETE SET NULL`) and a built-in `ask_expert` consultation tool hosted in the in-process `cherry-tools` MCP server.

### Runtime scope and conditional exposure

- **Supported runtimes**: `claude-code` and `pi-durable` (the runtimes that mount `cherry-tools`). `local` Agents do not mount `cherry-tools`, so `AgentService` rejects `expertModel` on `type === 'local'` just like `model`, `planModel`, and `smallModel`.
- **Conditional registration**: Gate `ask_expert` through `resolveAgentMcpToolExposure` so it is registered **only** when `agent.expertModel` is configured. Unconfigured Agents incur zero tool-schema token overhead and cannot issue futile calls. Include the flag in both `claude-code` (`agentSessionWarmup.ts`) and `pi-durable` (`piConnectionSignature.ts`) rebuild signatures so configuring or clearing `expertModel` takes effect cleanly.
- **Discovery and runtime safety metadata**: When exposed, register `ask_expert` with `_meta: { [MCP_ALWAYS_LOAD_META_KEY]: true }` (so `pi-durable` does not hide it behind `tool_search`), `annotations: { readOnlyHint: true }`, `callers: ['model']` (preventing `codemode` loops), and concise conditional guidance in `buildAgentPrompt.ts`. Execute long-running consultations through `tasks.runAsTaskIfSupported(...)` where supported.

### Consultation contract and execution safety

- **Exact-model, single-turn, tool-less call**: Execute via `AiService.generateText` with `contextOwner: 'caller'` and `requestOptions: { maxRetries: 0 }` so global `chat.retry.fallback_model_ids` can never silently substitute a different (potentially weaker) model. Validate that the configured provider and model exist, are enabled, and support chat before spending a call.
- **Reasoning-model compatibility**: Never hardcode a tight `maxOutputTokens` cap (e.g. `4096`) or a forced `temperature` that breaks Claude/reasoning models; opt reasoning-capable expert models in safely according to their declared reasoning controls.
- **Bounded input, budget, and timeouts**: Accept a compact, self-contained question (`objective`, `context`, `question_type`, optional `attempts`, `boundaries`, `output_format` — no unused fields), isolate untrusted context with explicit delimiters, enforce a total prompt character cap across all fields, apply a per-call timeout with clean abort propagation, and cap successful consultations per connection session (default 8; failures and user aborts do not burn budget, and concurrent calls snapshot their own call index).
- **Usage attribution**: Attribute expert token spend to the owning Agent session rather than unattributed `'chat'` usage.
- **UI and self-config alignment (open for Spec review)**: Place the Expert model picker in the paged `AgentEditDialog` (using an AI-SDK chat-model filter rather than the executor runtime filter) and decide whether `agentConfigTool` / `ProfilePaneSettings` should also expose it, keeping `planModel`/`smallModel` hidden as today.

## Alternatives considered

- **Adopt Anthropic's server-side advisor tool** — Rejected: vendor-locked to Anthropic first-party models and coupled to provider beta headers (#16135).
- **Unconditionally register `ask_expert` and return `not_configured` errors** — Rejected: adds ~1.8k chars of unused tool schema to every Agent session and invites wasted tool calls.
- **Reuse `planModel` / `smallModel`** — Rejected: those are runtime-specific aliases hidden from the current `AgentEditDialog`; an AI-SDK cross-provider reviewer is a distinct concept.
- **Global Settings expert model** — Rejected: would silently spend tokens across every Agent without per-Agent opt-in.
- **Tool-using reviewer subagent** — Rejected: duplicates the executor's tool loop and latency instead of providing a bounded second opinion.

## Acceptance criteria

- AC1 — `agent.expert_model` is added as a nullable `user_model(id)` foreign key with `ON DELETE SET NULL`, passes the migration chain check, and is rejected by `AgentService` for `type === 'local'` Agents (verification: unit)
- AC2 — The Agent settings UI exposes an Expert model picker filtered to chat-capable AI-SDK models and round-trips setting, changing, and clearing `expertModel` without affecting `planModel` or `smallModel` (verification: renderer)
- AC3 — `ask_expert` is omitted from `cherry-tools` when `expertModel` is unset, and when set is exposed on `claude-code` and `pi-durable` with always-load, read-only, model-only caller metadata, prompt guidance, and connection rebuild invalidation (verification: unit)
- AC4 — An `ask_expert` call executes one tool-less turn against the exact configured enabled model with global fallback disabled, supports reasoning models without forced temperature or low token caps, propagates timeouts/aborts, and attributes usage to the Agent session (verification: unit)
- AC5 — Total prompt length across all input fields is capped before calling the provider, untrusted context is delimited, concurrent calls report accurate indices, failed or aborted calls do not burn the per-session budget, and calls beyond the budget are rejected with `max_uses_exceeded` (verification: unit)
- AC6 — All supported renderer locale catalogs include translated UI strings and pass `pnpm i18n:check` (verification: unit)

## Risks

- **Token spend.** A configured Agent can invoke an expensive expert model up to the per-session cap. Opt-in per-Agent configuration, no global fallback, model-only callers, and bounded prompt size contain exposure; if maintainers prefer per-call user confirmation for cost visibility, the approval policy can be changed from `auto` to `required` before implementation.
- **No automatic transcript access.** Because the tool is client-side and provider-agnostic, the executor must distill relevant context; weak summaries produce weak advice.
- **Session-scoped budget.** Keeping the call counter on the per-session `cherry-tools` instance resets it on reconnect. A durable cross-reconnect ledger is out of scope for the initial layer.
- **UI surface creep.** `AgentEditDialog` recently simplified away `planModel` and `smallModel`; placing `expertModel` in `Advanced` or `Run` requires maintainer sign-off on information density before implementation lands.
