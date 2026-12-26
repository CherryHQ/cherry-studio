# Agent Note: Agent session recovers after provider input-inspection rejection

Status: implemented

English | [中文](2026-11-29-agent-poisoned-history-recovery.zh.md)

## Problem

An Agent session (Claude Code runtime, third-party `Qwen/Qwen3.8-Flash` via `api.commandcode.ai`) became permanently unrecoverable after one provider rejection (#20174): a permission-classifier denial embedded ~1100 characters of defensive security text into history, and the next provider call returned `400 {"error":{"message":"<400> InternalError.AlgoInspectionFailed: Input text data may contain inappropriate content.","type":"data_inspection_failed"}}`. Every retry resent the same history and failed identically; switching models did not remove the flagged text.

Two product gaps combined: `classifyErrorCategory` in `src/shared/utils/errorCategory.ts` had no anchored signal for a structured `data_inspection_failed` code, the DashScope "Input text data may contain inappropriate content" sentence, or the gateway respellings (`DataInspectionFailed`, `AlgoInspectionFailed`), so the 400 fell through to `bad_request`/`unknown` and rendered as a raw JSON dump. And the agent message list blocked assistant deletion (`message.role !== 'assistant'` in `src/renderer/pages/agents/messages/agentMessageListAdapter.tsx`), so the poisoned tool turn could not be removed; timeline segment rows (`<id>:part:<partId>`) would also have missed the durable message id if deletion were simply unblocked.

## Decision

Classify gateway input-inspection rejections as `content` and make single-message deletion a working recovery path for agent sessions: `src/shared/utils/errorCategory.ts` shares the structured-evidence analysis with the DashScope gate — a parsed `code`/`type` value of `data_inspection_failed` or a gateway respelling (`DataInspectionFailed`, `AlgoInspectionFailed`, `algo_inspection_failed`, optionally `InternalError.`-prefixed), the DashScope sentence, or a line-initial token in unparsed text counts, while prose mentions and escaped echoes inside validation messages stay `bad_request`. The `content` classification renders the localized content diagnosis in `ErrorBlock` (which offers no settings or AI-diagnosis action for content errors); `src/renderer/utils/errorDiagnosis.ts` reuses the same anchored matchers for its context hint. The user-facing recovery surface is the delete affordance plus fork-from-before, not AI diagnosis. `canDeleteMessage` now allows `user` and `assistant` rows while still blocking `system` and timeline `marker`/`interrupted` placeholders, and the adapter maps any segment id back to its `sourceMessageId` before calling DataApi DELETE; the wrapper stays `undefined` when the session provides no delete capability so the no-delete affordance is preserved. Main's delete guard is per-message: a reclaimable-bound row locks only when a replacement handoff actually admitted that message (cutoff ancestry), or covers it while a submission is in flight; excluded sibling branches stay deletable.

Two review hardening rules from #25867 are part of this decision. The mapped delete callback is shared by the single-delete action and the bulk selection controller, so selecting a later continuation segment (`<id>:part:<partId>`) deletes its durable run instead of reporting success while the reply remains; the renderer never silently succeeds for an unknown id and lets Main throw `notFound`. Deleting a settled assistant reply while its preceding user input is still natively bound (`inputContextId`/`nativeSessionId` on the parent) is rejected with `native input binding` in `deleteSessionMessageTx`, because a warm send would reuse the native follow-up handle and a cold send would resume the same thread, leaving the flagged content in the native transcript. Fork-from-before through a verified clean native checkpoint remains the recovery path for natively bound runs.

## Alternatives considered

- Match only the exact `data_inspection_failed` string: rejected because upstream wording varies across message, `type`, and code fields (`AlgoInspectionFailed`, `DataInspectionFailed`, `inappropriate content`) and the classifier deliberately classifies by signal.
- Allow deletion for every role including `system`: rejected because setup/system rows have no durable user recovery meaning and marker/interrupted rows own no message of their own.
- Ship tool-text PATCH editing in the same PR: deferred because delete plus existing fork-from-before is sufficient to unblock the session, while `edit_resend` is checkpoint-bound and user-only.
- Add a new dedicated error category: rejected because `content` already exists with the correct no-settings `navTarget`; a new category would fork i18n, diagnosis, and doctor checks for one provider's wording.

## Consequences

A poisoned history message now classifies as `Content blocked by safety system` instead of a raw 400, and an agent user can delete the single flagged user/assistant message (single or multi-select) or fork from before it, then retry from the repaired DB head. `deleteSessionMessageTx` keeps its existing guards (root, in-flight delivery, native input binding) and now also rejects an assistant deletion whose parent input is still natively bound, plus fork-prefix invalidation, so the repair path does not bypass Main safety and does not present deletion as a successful fix when the native thread would still replay the flagged content. Genuine request failures and other content signals are unaffected.

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/shared/ai/__tests__/providerError.test.ts src/renderer/utils/__tests__/errorClassifier.test.ts`: 518 tests pass.
- Regression — `pnpm vitest run src/renderer/pages/agents/messages/__tests__/agentMessageListAdapter.test.tsx src/renderer/pages/agents/messages/__tests__/agentMessageEditing.test.tsx`: 39 tests pass.
- Regression — `pnpm exec oxlint` on all seven changed source/test files: clean.
- Regression — `git diff --check`: clean.
