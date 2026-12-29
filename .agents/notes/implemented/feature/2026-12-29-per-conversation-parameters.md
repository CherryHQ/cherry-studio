# Agent Note: Restore per-conversation temperature, system prompt, and streaming overrides

Status: implemented

English | [中文](2026-12-29-per-conversation-parameters.zh.md)

## Problem

In Cherry Studio 2.2.10–2.2.12, model temperature, system prompt presets, and the streaming output toggle existed only on the assistant-level edit dialog (`AssistantEditDialog`). Users who needed a one-off lower temperature, a temporary system prompt role, or non-streaming output for a single conversation (for example, to work around proxy streaming issues) had to mutate shared assistant defaults, affecting every other conversation under that assistant. The `+` quick panel's Prompt action (`QuickPhrasesButton`) inserts user message snippets into the composer input rather than configuring the system prompt.

## Current behavior and evidence

Before this change, `topicTable` (`src/main/data/db/schemas/topic.ts`), `TopicSchema` (`src/shared/data/types/topic.ts`), and `TopicService` held no per-conversation parameter fields. `PersistentChatContextProvider` passed only `assistantId` into `buildStreamRequest` across its four dispatch branches, `buildAgentParams` read temperature and `streamOutput` solely from `assistant.settings`, and `assembleSystemPrompt` / `anthropicCache` / `AiService.routeTurn` read solely from `assistant.prompt`. `src/renderer/types/topic.ts` contained an unused `prompt?: string` field that `mapApiTopicToRendererTopic` never populated.

## Bounded context and domain model

Three bounded contexts coordinate per-conversation parameter overrides without mutating shared assistant records:

- **Topic Persistence (`src/shared/data/types/topic.ts`, `src/shared/data/api/schemas/topics.ts`, `src/main/data/db/schemas/topic.ts`, `TopicService`, `TemporaryChatService`)**: owns a sparse nullable `TopicSettings` object (`enableTemperature`, `temperature`, `prompt`, `streamOutput`) stored in the additive `topic.settings` JSON column. Absence of an override key means inherit from the assistant; explicit `prompt: ""` means clear the system prompt for this conversation; explicit `enableTemperature: false` means disable custom temperature (use model default).
- **Main AI Request Pipeline (`src/main/ai/types/requests.ts`, `PersistentChatContextProvider`, `TemporaryChatContextProvider`, `params/topicSettings.ts`, `buildAgentParams`, `capabilities`, `assembleSystemPrompt`, `features/simulateStreaming`, `features/anthropicCache`, `AiService.routeTurn`)**: carries `topicSettings` solely as a main-internal field on `AiChatRequest` (never exposed on renderer IPC input schemas) and resolves effective values at request build time via pure helpers (`resolveEffectiveTopicSampling`, `resolveEffectiveSystemPrompt`).
- **Renderer Chat Composer (`src/renderer/types/topic.ts`, `useTopic.ts`, `ChatComposerStateContext`, `ChatContent`, `ConversationParametersPopover`, `ChatComposer`)**: renders a permanent compact popover trigger beside `ChatModelControl` inside `sendAccessory` (independent of `chat.input.toolbar.pinned_tools`), commits sparse updates exclusively through `PATCH /topics/:id`, and imports Prompt library entries (`GET /prompts`) by copying text into the conversation's `settings.prompt`.

## Ownership and boundaries

- **`TopicService`** is the authoritative writer for persistent `topic.settings`, enforcing `normalizeTopicSettings` on read and write, storing DB `NULL` when no active override flag remains, copying `settings` during `duplicate`, preserving `settings` across `assistantId` changes, and excluding topics with non-null `settings` from `reuseOrCreatePlaceholder`.
- **`TemporaryChatService`** stores and promotes normalized `settings` across `createTopic` and `persist` so in-memory conversations do not drop overrides when persisted (first-release UI targets persistent chat topics only).
- **Main context providers (`PersistentChatContextProvider`, `TemporaryChatContextProvider`)** read authoritative `topic.settings` from the service layer and attach it to `AiStreamRequest` across every dispatch branch (`submit-message`, `regenerate-message`, in-place `retryMessageId`, `continue-conversation`, and `steer-continuation`). Fallback chains (`buildFallbackModels`, `buildApiKeyFallbackModels`) forward `args.request` unchanged and therefore inherit `topicSettings`.
- **AI parameter resolution (`buildAgentParams` and helpers)** owns merging `topicSettings > assistant defaults > DEFAULT_ASSISTANT_SETTINGS` and applying all existing model/provider safety gates (`getTemperature`, `stripUnsupportedModelParams`) after overrides are merged.
- **`ConversationParametersPopover`** owns local editing drafts (`sliderValue`, `promptDraft`, `isPromptDirty`), commits writes via `onUpdateTopicSettings` (`PATCH /topics/:id`), and never invokes `updateAssistant` or `updateAssistantSettings`.

## Invariants

- **Assistant immutability**: editing, clearing, or resetting conversation parameters only writes `topic.settings` via `PATCH /topics/:id` and never mutates the bound `assistant` row or other topics sharing that assistant.
- **No placeholder cross-contamination**: `TopicService.reuseOrCreatePlaceholder` requires `isNull(topicTable.settings)` so creating a new conversation never reuses an empty unsent topic whose parameters were already customized.
- **Tri-state semantics and sparse normalization**: `normalizeTopicSettings` retains `temperature` only when `enableTemperature !== undefined`, preserves `prompt: ""` as an explicit empty override distinct from `prompt: undefined` (inherit), and collapses objects with no active override flags to `undefined` (DB `NULL`).
- **Dispatch branch parity**: all four `PersistentChatContextProvider` branches (`submit-message`, `regenerate-message` / retry, `continue-conversation`, `steer-continuation`) forward `topic.settings` identically.
- **Model safety gates remain authoritative**: explicit session temperature overrides take precedence over `model.customParameters.temperature`, but unsupported models (such as Gemini 3 and Claude fixed-sampling models) still strip temperature via `getTemperature` and `stripUnsupportedModelParams`.
- **Non-streaming without an assistant**: `simulateStreamingFeature.applies` checks both `scope.capabilities?.streamOutput === false` and `scope.request.topicSettings?.streamOutput === false`, preserving `reasoning-extraction < simulate-streaming` ordering in `INTERNAL_FEATURES`.
- **Cache volatility accuracy**: `anthropicCache` inspects `resolveEffectiveSystemPrompt(assistant, topicSettings)` so a volatile variable in a session prompt skips cache breakpoints even when the assistant prompt is static.

## Lifecycle, failure, and recovery

- **Create / edit / commit**: `Slider` commits on `onValueCommit` and `Textarea` commits on blur, explicit Apply, or popover close (never per drag frame or keystroke), avoiding SQLite write spam and SWR jitter.
- **Reset and topic switching**: per-field reset strips only that override key (normalizing empty objects to `null`); Reset all sends `{ settings: null }`. Switching `topicId` closes the popover, resets local drafts, and guards async commits against `topicIdRef.current !== expectedTopicId` so drafts from topic A cannot write into topic B.
- **Failed writes**: commit errors are logged and surfaced with a toast notification without mutating assistant state.
- **Rollback safety**: because `0070_add_topic_settings.sql` is a pure additive nullable column (`ALTER TABLE \`topic\` ADD \`settings\` text;`), hiding the UI trigger and ignoring `topic.settings` in main cleanly reverts behavior without dropping columns or rebuilding tables.

## Falsifiable assumptions and revisit conditions

- **Assumption 1**: Placing the entry permanently in `ChatComposer` `sendAccessory` ensures visibility for both new and upgraded users whose persisted `chat.input.toolbar.pinned_tools` excludes new tools. **Revisit if**: composer width constraints require relocating the trigger into the top bar or an overflow menu.
- **Assumption 2**: Prompt presets are copied as plain text into `topic.settings.prompt` rather than dynamically linked by prompt ID, letting users tweak the prompt freely for one conversation. **Revisit if**: users request live-linked prompt templates that update existing conversations automatically when edited.
- **Assumption 3**: Existing `topic.settings` survive `assistantId` reassignment because overrides belong to the conversation. **Revisit if**: user testing shows switching assistants should clear conversation-level overrides.
- **Assumption 4**: Session scope stays strictly limited to the three requested controls (temperature, system prompt, stream output). **Revisit if**: future specs promote `topP`, `maxTokens`, or other sampling fields into `TopicSettings`.

## Alternatives considered

- Adding the trigger to `ComposerToolbarShortcuts` (`pinned_tools`) was rejected because existing users already have persisted `chat.input.toolbar.pinned_tools` preferences and would not automatically see the restored control.
- Placing the trigger only in the top bar right pane was rejected because it sits farther from the model/speed controls and is harder to discover when top-bar chrome is narrow or collapsed.
- Storing overrides in renderer memory only was rejected because restarts and window reloads would silently drop user-configured conversation parameters.
- Appending the session prompt onto `assistant.prompt` was rejected because users need both full role replacement and explicit clearing (`""`) without editing the assistant.
- Letting `model.customParameters.temperature` keep precedence over explicit session temperature overrides was rejected because changing temperature inside a conversation must take visible effect unless forbidden by model protocol gates.

## Decision

Add a single nullable JSON column `settings` (`TopicSettings`) to `topic` via append-only migration `0070_add_topic_settings.sql`, enforce sparse normalization and placeholder isolation in `TopicService` (plus `TemporaryChatService` compatibility), propagate `topicSettings` through all main-process chat dispatch branches into `buildAgentParams` / `capabilities` / `assembleSystemPrompt` / `simulateStreaming` / `anthropicCache` / `AiService.routeTurn`, and expose a permanent `ConversationParametersPopover` trigger in `ChatComposer`'s `sendAccessory` with full 18-locale i18n coverage.

## Compatibility and migration

Migration `migrations/sqlite-drizzle/0070_add_topic_settings.sql` executes a single in-place metadata operation: `ALTER TABLE \`topic\` ADD \`settings\` text;` with no `DEFAULT`, no `NOT NULL`, and no table rebuild. Existing topics retain `NULL` (domain `undefined`) and continue inheriting assistant defaults unchanged.

## Consequences

Users can adjust model temperature, system prompt (with one-click preset import or explicit clear), and streaming output per conversation without touching shared assistant defaults. Ordinary chat topics gain a durable sparse override layer whose JSON schema can accommodate future fields without another table migration, while Agent Sessions, `AssistantEditDialog`, and `QuickPhrasesButton` retain their existing contracts unchanged.

## Verification

- AC1 — `pnpm db:migrations:check`, `src/main/data/services/__tests__/TopicService.test.ts`, and `src/main/data/services/__tests__/TemporaryChatService.integration.test.ts`: verify additive migration integrity, persistence/normalization/clear/reset semantics, `reuseOrCreatePlaceholder` isolation, `duplicate` copying, `assistantId`-switch retention, temporary chat `persist()` preservation, and untouched assistant rows.
- AC2 — `src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts`, `assembleSystemPrompt.test.ts`, `capabilities.test.ts`, and `features/__tests__/anthropicCache.test.ts`: verify temperature override precedence over assistant defaults and `customParameters.temperature`, Gemini 3 safety stripping, bidirectional `streamOutput` override (including assistant-less `simulate-streaming` and plugin ordering), prompt override and `""` clear, and Anthropic cache volatility checks.
- AC3 — `src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.test.ts` and `TemporaryChatContextProvider.test.ts`: verify `topicSettings` forwarding across `submit-message`, `regenerate-message`, in-place retry, `continue-conversation`, and `steer-continuation`, with zero cross-contamination between topics sharing one assistant.
- AC4 — `src/renderer/components/composer/variants/chat/__tests__/ConversationParametersPopover.test.tsx`, `src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`, and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx`: verify UI writes target `PATCH /topics/:id` without mutating assistants, preset copy import, explicit clear vs reset, topic-switch isolation, unsupported-model disabling, and zero regression in `AssistantEditDialog`.
