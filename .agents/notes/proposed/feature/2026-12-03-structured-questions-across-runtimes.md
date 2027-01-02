# Agent Note: Consistent structured questions across Agent runtimes

Status: proposed

English | [中文](2026-12-03-structured-questions-across-runtimes.zh.md)

## Problem

[Issue #20215](https://github.com/CherryHQ/cherry-studio/issues/20215): users install skills that ask structured, multiple-choice questions to steer long Agent workflows. The same workflow renders an interactive question with Claude Agent (through its `AskUserQuestion` tool) while DeepSeek Harness (DSH) falls back to plain text choices. Users cannot tell whether the skill is misconfigured or the selected runtime lacks the interaction capability.

Related owners stay unchanged: `AskUserQuestion` validation and semantics live in `packages/agent-behavior` (see the [agent-behavior decision](../architecture/2026-10-18-agent-behavior-package.md)); per-runtime capability descriptors live in `src/shared/ai/agentRuntimeCapabilities.ts` (see the [runtime capabilities decision](../architecture/2026-11-26-desktop-agent-runtime-capabilities.md)); parent-routed structured questions for delegated tasks are covered by the [local delegation decision](2026-11-09-local-agent-delegation.md). None of them declares per-runtime structured-question support, a fallback contract, or the A2UI boundary.

## Proposal

### Capability reporting

Add `structuredQuestions` to `AgentRuntimeCapabilities` (true for `claude-code`, `pi`, `pi-durable` and `local`) and a preset-level `supportsStructuredQuestions({ agentType, presetId })` gate in a new `src/shared/ai/structuredQuestionCapability.ts`. The DeepSeek Harness preset (`deepseek-harness`) is the known unsupported runtime; unknown presets fail open so new CLIs are not silently degraded.

### Normalized controls

Reuse the existing renderers for every runtime that declares support: `AskUserQuestionComposer` (single-select, multi-select, custom-text notes, elicitation, `native-request` + interview actions) and `projectInteractionForm` (`question` / `native-question` / `elicitation` forms). No new widget system.

### Unsupported-runtime fallback

The trigger is the resolved session capability state — `supportsStructuredQuestions({ agentType, presetId }) === false` for the active session — not the arrival of an `AskUserQuestion` approval. The DeepSeek Harness preset never emits that approval; its skill steps surface as ordinary text.

When support is false, show an explicit capability notice driven by that state before any plain-text fallback — in the composer (`agent.askUserQuestion.unsupportedNotice`) as a persistent agent-mode hint visible even with no pending question, and in the remote projection (`remote.interaction.questionUnsupported` notice) as part of the session capability. When a pending `AskUserQuestion` approval does exist under an unsupported preset (for example, forwarded after a runtime switch), the same notice precedes the fallback controls. Never synthesize controls from unstructured prose.

### Preservation across switch and retry

Key unsubmitted-answer drafts by approval id today, so a runtime switch (DSH to Claude Agent) or a retried step that re-issues the same questions under a new approval id loses the pending selection. Migrate the draft when the new request carries the same question digest and the target has no answer yet; the migrated answer is still submitted exactly once against the new approval id.

### Contract boundary

A structured question is the schema-validated `AskUserQuestion` contract only (1-4 questions, 2-4 options each). Arbitrary A2UI / remote UI output stays unsupported. Document this in `local-agent-runtime.md` and `adding-a-runtime.md`.

## Alternatives considered

- Full per-preset capability matrix for every CLI: accurate but a maintenance burden that drifts from reality; the denylist with fail-open covers the known gap (DSH) without it.
- Parse DSH's plain-text choices into synthetic controls: violates the non-goal, risks hallucinated options, and hides the real limitation.
- Separate fallback composer for unsupported runtimes: duplicates the existing free-text path (custom answer textarea / `customText` note) for no benefit.

## Acceptance criteria

- AC1 — Every library runtime reports structured-question support, and the DeepSeek Harness preset reports unsupported. (verification: unit — capability owners)
- AC2 — The same structured single-select request renders equivalent usable controls in every runtime that declares support. (verification: renderer and main — composer/projection owners)
- AC3 — The same structured multi-select request renders equivalent usable controls in every runtime that declares support. (verification: renderer and main — composer/projection owners)
- AC4 — An unsupported preset explains the limitation from its capability state alone — verifiable by selecting the preset with no pending question — before presenting the plain-text fallback. (verification: renderer and main — composer/projection owners)
- AC5 — Switching runtimes or retrying re-issues the same questions without losing the pending question or selected answer, and submits the answer exactly once. (verification: unit and renderer — draft-cache owner)
- AC6 — The supported contract boundary (schema-validated questions only; no arbitrary A2UI, no prose-synthesized controls) is documented. (verification: docs gate — docs owner)

## Risks

- Preset capabilities drift as CLIs add or remove elicitation support; the denylist needs evidence-backed updates.
- Draft migration could attach a stale answer to an unrelated question; mitigated by digest matching and empty-target-only copying.
- Remote clients may ignore the warning notice; the form remains submittable as plain text, so no answers are lost.
