# Agent Note: Agent next-prompt suggestions

Status: implemented

English | [中文](2026-11-14-agent-prompt-suggestions.zh.md)

## Problem

After an Agent reply, users often type a short follow-up whose intent is already clear from the conversation. They need an optional draft suggestion, not an automatic message or another Agent execution.

## Decision

Enable `agent.input.suggestions.enabled` by default, with an opt-out in the input settings. Only the Agent session composer supplies suggestions; ordinary chat and message editing do not. The user confirmed the default-on behavior during development.

Prediction generation belongs to the active native runtime; the renderer only presents and accepts an ephemeral suggestion. The request in [the prediction research](https://mcnnox2fhjfq.feishu.cn/docx/NfzKdatIlojMa1xJ4KDcqdoInry) calls this `prompt_predict`; the pinned Claude Agent SDK 0.3.311 exposes `Options.promptSuggestions` and `SDKPromptSuggestionMessage`, not a method named `prompt_predict`.

For Claude Code, opt into native suggestions through the existing Query options, including warm Query initialization. Keep the single native reader alive after `result` and consume `prompt_suggestion` through the typed native observation. Never submit a synthetic prediction turn or fall back to `ai.text.generate`. Preserve native suppression, including first-turn, Plan-mode, error and usage-limit gates. Native generation settings, context and cache policy remain Claude's responsibility.

For pi and pi-durable, request at most one suggestion after a successful interactive root turn. Capture the runtime's effective model context at completion, including its compaction view, rather than reconstructing it from four product messages. Make a cancellable, one-response model request through the existing native model binding and Cherry gateway. Append the Claude Code suggestion instruction from the linked research verbatim to an isolated context copy, as requested by the user. The instruction is stored in `src/main/ai/runtime/promptSuggestion.ts`; do not rewrite its wording for Pi. Retain parent tool declarations for cache-prefix compatibility, never enter an agent tool loop, and abort at the first streamed tool call. Do not append this request or response to either native or product history, create a durable task or child, change the branch head, or modify goals. Patch native Pi `createQueryFork` APIs and pi-ai provider options: preserve parent reasoning and explicit cache breakpoints, add no cache breakpoint to the prediction suffix, and disable continuation writes. Do not substitute `cacheRetention: none` for `skipCacheWrite`. Automatic server-side caching remains provider-controlled. Add no prediction-specific timeout or retry override. Gateway billing remains the single accounting owner, without attributing suggestion output to an assistant reply.

Main starts generation at eligible turn end; renderer reads only consume existing state. Main owns the ephemeral result and its session, native-context generation, source reply and model identity. A result is publishable only for the same successfully completed root reply with no intervening input, reset, compaction, model/branch change, interruption or connection replacement. Invalidate and cancel owned work on those transitions and shutdown. Claude's suggestion UUID is an event identity, not a source-turn ID; if the native event cannot be associated unambiguously with the completed reply, discard it. Resident native snapshots may seed the latest suggestion until a real user message; observation gaps clear it, and archived transcripts do not generate it. Pi applies the documented two-assistant-message and 10,000-token cache gates. The first text block passes wrapper/label cleanup and candidate filters (under 100 UTF-16 units and at most 12 approximate multilingual words); display checks reject controls, command prefixes and recognized secrets without rewriting the accepted text. Unknown private feature flags, backoff and unused-streak defaults are not invented. Failure or suppression leaves the composer usable and does not change turn success.

Retain the default-on preference. Disabled suggestions must not start Pi prediction requests and must disable Claude opt-in on new and warmed connections. If the pinned SDK has no public live pause control, apply an option change through the existing safe connection-rebuild mechanism at an idle boundary; do not interrupt a running turn or send an undocumented control message. Suppress display immediately and discard already-running results. Opening history, headless runs and autonomous child-result turns do not initiate host predictions. Other runtimes retain their existing prediction behavior; this change covers only Claude Code, pi and pi-durable.

Display the suggestion as muted overlay text, separate from the document and its saved draft. Unmodified Tab or the forward arrow (Right in LTR, Left in RTL) inserts literal editable text without sending. Escape dismisses it for that reply. User input, attachments, tokens, queued follow-ups, editing, hidden composer layers and new turns suppress suggestions. Cancel stale requests; late results cannot cross a session or model boundary. Preserve quick-panel handling, prompt-variable navigation, Shift+Tab Plan controls and IME composition. Suggestions are not persisted as messages or drafts before acceptance.

## Alternatives considered

- Append a prediction to the Agent answer: rejected because it pollutes the transcript and couples assistance to every runtime's prompt.
- Send predictions automatically: rejected because prediction is not user authorization.
- Default off: rejected by the user; predictions remain optional and can be disabled.
- Keep the renderer's four-message `ai.text.generate` implementation: rejected for these runtimes because it loses native context and bypasses Claude's prediction/cache policy.
- Persist a prediction fork, durable task or child: rejected because a suggestion must not alter recovery, transcript or execution ownership.
- Separate model picker or standalone service: deferred; use the active runtime model and existing session lifecycle.

## Verification

- AC1 — `src/renderer/components/composer/variants/agent/useAgentPromptSuggestion.ts` and `src/renderer/components/composer/variants/__tests__/useAgentPromptSuggestion.test.ts` limit predictions to Agent session composers with default-on opt-out.
- AC2 — `src/renderer/components/composer/ComposerSurface.tsx` and `src/renderer/components/composer/variants/__tests__/useAgentPromptSuggestion.test.ts` verify Tab/forward-arrow literal insertion without sending and Escape dismissal per reply.
- AC3 — `src/renderer/components/composer/variants/agent/useAgentPromptSuggestion.ts` and `src/renderer/components/composer/variants/__tests__/useAgentPromptSuggestion.test.ts` protect existing drafts/attachments and ignore stale or cross-boundary results.
- AC4 — `src/renderer/components/composer/ComposerSurface.tsx`, `src/renderer/components/composer/ComposerSurfaceRuntime.tsx`, and `src/renderer/components/composer/__tests__/ComposerSurface.coldInput.test.tsx` preserve QuickPanel, prompt-variable Tab, Shift+Tab, and IME composition.
- AC5 — `src/main/ai/runtime/promptSuggestion.ts`, `src/main/ai/runtime/__tests__/promptSuggestion.test.ts`, `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.ts`, `packages/agent-runtime-pi-durable/src/runtime.ts`, and `packages/agent-runtime-pi-durable/tests/runtime.test.ts` verify detached Pi query forks without tool execution or history writes.
- AC6 — `src/renderer/components/composer/ComposerSurface.tsx` renders the muted overlay suggestion and Tab hint with semantic theme tokens.
- AC7 — `src/main/ai/runtime/claudeCode/ClaudePromptSuggestion.ts`, `src/main/ai/runtime/claudeCode/__tests__/ClaudePromptSuggestion.test.ts`, `src/main/ai/runtime/claudeCode/agentSessionWarmup.ts`, and `src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts` enable native Claude `promptSuggestions` on cold and warm queries.
- AC8 — `src/main/ai/agentSession/AgentSessionRuntimeService.ts`, `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`, and `src/main/ai/runtime/claudeCode/__tests__/ClaudePromptSuggestion.test.ts` verify invalidation on reset, compaction, input, model/branch switch, connection replacement, and shutdown.
- AC9 — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts` and `src/main/ai/runtime/__tests__/promptSuggestion.test.ts` verify preference opt-out and suppression for headless/autonomous runs.
- AC10 — Shipped in PR #24722 across Claude Code, Pi, and Pi Durable runtimes with native prediction wiring in `src/main/ai/runtime/promptSuggestion.ts` and `src/main/ai/runtime/claudeCode/ClaudePromptSuggestion.ts`.

## Consequences

Eligible replies may add model requests and provider charges. Native-context prediction can send system instructions, tool results and attachments already in that runtime context to its configured provider; this intentionally replaces the previous four-message text-only limit. Claude may suppress suggestions even when enabled, and its event has no explicit source-turn ID, so conservative rejection can reduce availability. Provider cancellation is best effort; identity checks remain mandatory. A preference change may take effect for native generation only after a busy Claude connection safely reaches an idle rebuild boundary. The user explicitly waived the Spec approval gate for implementation. This note stays proposed until every acceptance criterion has evidence, including provider-backed verification.
