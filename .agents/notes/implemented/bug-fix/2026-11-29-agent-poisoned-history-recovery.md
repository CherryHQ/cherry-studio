# Agent Note: Agent session recovers after provider input-inspection rejection

Status: implemented

English | [中文](2026-11-29-agent-poisoned-history-recovery.zh.md)

## Problem

An Agent session (Claude Code runtime, third-party `Qwen/Qwen3.8-Flash` via `api.commandcode.ai`) became permanently unrecoverable after one provider rejection (#20174): a permission-classifier denial embedded ~1100 characters of defensive security text into history, and the next provider call returned `400 {"error":{"message":"<400> InternalError.AlgoInspectionFailed: Input text data may contain inappropriate content.","type":"data_inspection_failed"}}`. Every retry resent the same history and failed identically; switching models did not remove the flagged text.

Two product gaps combined: `classifyErrorCategory` in `src/shared/utils/errorCategory.ts` had no anchored signal for a structured `data_inspection_failed` code, the DashScope "Input text data may contain inappropriate content" sentence, or the gateway respellings (`DataInspectionFailed`, `AlgoInspectionFailed`), so the 400 fell through to `bad_request`/`unknown` and rendered as a raw JSON dump. And the agent message list blocked assistant deletion (`message.role !== 'assistant'` in `src/renderer/pages/agents/messages/agentMessageListAdapter.tsx`), so the poisoned tool turn could not be removed; timeline segment rows (`<id>:part:<partId>`) would also have missed the durable message id if deletion were simply unblocked.

## Decision

Classify gateway input-inspection rejections as `content` and make single-message deletion a working recovery path for agent sessions: `src/shared/utils/errorCategory.ts` shares the structured-evidence analysis with the DashScope gate — a parsed `code`/`type` value of `data_inspection_failed` or a gateway respelling (`DataInspectionFailed`, `AlgoInspectionFailed`, `algo_inspection_failed`, optionally `InternalError.`-prefixed), the DashScope sentence, or a line-initial token in unparsed text counts, while prose mentions and escaped echoes inside validation messages stay `bad_request`. The `content` classification renders the localized content diagnosis in `ErrorBlock` (which offers no settings or AI-diagnosis action for content errors); `src/renderer/utils/errorDiagnosis.ts` reuses the same anchored matchers in the `diagnoseError` context hint, which no production `ErrorBlock` path consumes for content-classified errors. The user-facing recovery surface is the delete affordance plus fork-from-before, not AI diagnosis. `canDeleteMessage` now allows `user` and `assistant` rows while still blocking `system` and timeline `marker`/`interrupted` placeholders, and the adapter maps any segment id back to its `sourceMessageId` before calling DataApi DELETE; the wrapper stays `undefined` when the session provides no delete capability so the no-delete affordance is preserved. Main's delete guard is per-message: a row locks when a replacement handoff actually admitted it — the cutoff's ancestry after its last `data-clear` boundary, limited to reference-history rows, checked regardless of whether the row's own binding survives migration — or when a pending handoff covers it while a turn is in flight (a pending cross-session delivery, or the pending assistant row ordinary interactive dispatch persists before admission); excluded sibling branches and pre-clear replies stay deletable.

Two review hardening rules from #25867 are part of this decision. The mapped delete callback is shared by the single-delete action and the bulk selection controller, and the selection controller additionally resolves every selected segment id to its durable source id from the pre-delete snapshot (deduped) before the first DELETE, so a history refresh mid-loop cannot lose a continuation's mapping; selecting a later continuation segment (`<id>:part:<partId>`) deletes its durable run instead of reporting success while the reply remains. The renderer never silently succeeds for an unknown id and lets Main throw `notFound`. Deleting a settled assistant reply while its preceding user input is still natively bound (`inputContextId`/`nativeSessionId` on the parent) is rejected with `native input binding` in `deleteSessionMessageTx`, because a warm send would reuse the native follow-up handle and a cold send would resume the same thread, leaving the flagged content in the native transcript. Fork-from-before through a verified clean native checkpoint remains the recovery path for natively bound runs.

## Alternatives considered

- Match only the exact `data_inspection_failed` string: rejected because upstream wording varies across message, `type`, and code fields (`AlgoInspectionFailed`, `DataInspectionFailed`, `inappropriate content`) and the classifier deliberately classifies by signal.
- Allow deletion for every role including `system`: rejected because setup/system rows have no durable user recovery meaning and marker/interrupted rows own no message of their own.
- Ship tool-text PATCH editing in the same PR: deferred because delete plus existing fork-from-before is sufficient to unblock the session, while `edit_resend` is checkpoint-bound and user-only.
- Add a new dedicated error category: rejected because `content` already exists with the correct no-settings `navTarget`; a new category would fork i18n, diagnosis, and doctor checks for one provider's wording.

## Consequences

A poisoned history message now classifies as `Content blocked by safety system` instead of a raw 400, and an agent user can delete the single flagged user/assistant message (single or multi-select) or fork from before it, then retry from the repaired DB head. `deleteSessionMessageTx` keeps its existing guards (root, in-flight delivery, native input binding) and now also rejects an assistant deletion whose parent input is still natively bound, plus fork-prefix invalidation, so the repair path does not bypass Main safety and does not present deletion as a successful fix when the native thread would still replay the flagged content. Genuine request failures and other content signals are unaffected.

## Verification

- Regression — targeted `pnpm exec vitest run` over the nine affected suites (message service, history actions, session-messages handler, error classification, selection controller, agent adapter/editing): 1287 tests pass; the four files touched by the final formatting pass re-ran clean (261 tests), and the submission, session-history, chat-context and home-adapter suites pass (171 tests).
- Regression — `pnpm typecheck:node` and `pnpm typecheck:web`: pass.
- Regression — `pnpm exec oxlint --deny-warnings` and `pnpm exec oxfmt --check` on all changed source/test files: clean.
- Regression — `pnpm docs:check-pairing --write` on this note plus `pnpm docs:check-notes`: pairing recorded, format OK. `git diff --check`: clean.
