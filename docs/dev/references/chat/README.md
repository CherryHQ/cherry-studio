---
description: Chat domain contract — shared renderer modules, message tree, conversation sorting, composer modes, ordinary-chat context invariants, and navigation
sources:
  - packages/aiCore/src/contextOverflow.ts
  - packages/aiCore/src/core/context
  - src/renderer/components/chat
  - src/renderer/components/composer
  - src/renderer/services/ComposerDraftService.ts
  - src/renderer/pages/home/messages
  - src/renderer/pages/agents/messages
  - src/main/data/services/MessageService.ts
  - scripts/data-classify/data/target-key-definitions.json
  - src/shared/data/preference/preferenceSchemas.ts
  - src/shared/data/types/contextSettings.ts
  - src/shared/utils/contextSettings.ts
  - src/shared/data/types/assistant.ts
  - src/shared/data/types/model.ts
  - src/main/ai/constants.ts
  - src/main/ai/contextBuild
  - src/main/ai/streamManager/context/PersistentChatContextProvider.ts
  - src/main/ai/runtime/aiSdk/params/features/contextBuild.ts
  - src/main/ai/runtime/aiSdk/params/features/inLoopCompaction.ts
  - src/main/ai/runtime/aiSdk/params/features/contextOverflowRecovery.ts
  - src/main/ai/streamManager/persistence/trimToolOutputs.ts
  - src/main/ai/messages/attachmentBudget.ts
  - src/main/ai/messages/attachmentRouting.ts
  - src/main/data/services/ModelService.ts
  - src/renderer/pages/home/useChatRuntimeState.ts
  - src/renderer/pages/home/hooks/useChatWriteActions.ts
  - src/renderer/utils/errorToast.ts
  - src/shared/utils/errorCategory.ts
---

# Chat Reference

English | [中文](README.zh.md)

The **Chat** domain spans reusable renderer conversation modules, page-owned projections, the composer surface, SQLite topic message trees, conversation sorting, and ordinary persisted chat context budgets.

## Ownership & ACL

- **Shared chat renderer (`src/renderer/components/chat/`)**: `messages/` owns shared message-list contracts, rendering, tools, markdown, and streaming; `actions/` owns action descriptors and topic/session action sets; `{resourceList,shell,panes,flow}/` own navigation, conversation shell, auxiliary panes, and topic-tree visualization. Consumers import directly from the owning module — there is no root `@renderer/components/chat` barrel.
- **Composer (`src/renderer/components/composer/`)**: Owns the shared composer surface, Chat/Agent variants, private rich clipboard tokens, Agent Plan/Goal controls, slash-command completion, and next-prompt suggestion display.
- **Unsent drafts** share one in-memory snapshot per Chat topic or Agent session in a window. `ComposerDraftService` writes it to `CacheService`. Editors publish changes immediately and read the latest snapshot when returning from history or a temporary edit. Hidden editors retain the draft. The 24-hour expiry starts when the last editor closes or a draft is written without an editor.
- **Page projections (`src/renderer/pages/{home,agents}/messages/`)**: Own projections from business state into the shared message-list contract, including Home's `maxMessages` cut preview (`contextWindowBoundary.ts`) and error-toast `trimContext` handling.
- **Message tree (`@ref src/main/data/services/MessageService.ts#MessageService`)**: Sole authority for SQLite topic-message adjacency-list trees, sibling groups, compaction markers, and delete semantics.
- **Ordinary chat context (`src/main/ai/contextBuild/`, `PersistentChatContextProvider.ts`)**: Owns per-assistant/global context-setting resolution, token budgets, turn-start durable compaction, in-loop compaction, and overflow recovery for ordinary persisted chats. Agent sessions resolve context separately.

## Domain model

- **Message tree & context boundaries**: Topics store messages as an adjacency list under a virtual root (`MessageService`). Inserting a synthetic context-boundary marker excludes the marker and everything earlier on requests anchored after it without deleting visible history.
- **Ordinary chat context budget**: Six global preferences (`chat.context_settings.*`) merge field-by-field with assistant overrides in `resolveContextSettings.ts`. With a valid `contextWindow`, `resolveInputRoom.ts` computes `inputRoom = max(contextWindow - outputReservation, floor(contextWindow * 0.2))`, `trigger = floor(inputRoom * thresholdPercent / 100)`, and `keptRecentBudget = floor(trigger * 0.375)`. Unknown or non-positive windows skip window-derived compaction with no hidden default.
- **Agent composer controls & suggestions**: Plan is an independent Quick Panel toggle (`Shift+Tab`, native `plan`/`default` permission mode) absent from the Permission Mode submenu; Goal prefixes `/goal` without auto-sending; slash completion inserts removable Skill tokens for runtime-declared skills. Muted next-prompt suggestions (`agent.input.suggestions.enabled`) fill the draft on Tab/forward arrow without writing to session history.

### Conversation list sorting

Chat and Agent conversation lists save independent Group by and Sort by choices (`Last updated`, `Date created`, `Name`, or `Manually`) applied within each group while pinned rows keep pin order. `Last updated` uses `lastActivityAt` so renames never shift order; `Name` uses locale-aware ICU/CLDR collation sorted in the main process before page hydration so pagination stays consistent without a native SQLite ICU extension. See [Conversation Sorting, Composer Modes, and Ordinary Chat Context](./conversation-and-context.md#conversation-list-sorting) for full rules and first-upgrade inference.

## Invariants

- `INV-CHAT-01` — Topic messages form a SQLite-backed adjacency-list tree under a virtual root with consistent sibling groups, branch integrity, and compaction/delete semantics owned by `MessageService`. (Enforced by: `src/main/data/services/__tests__/MessageService.test.ts`, `src/main/data/services/__tests__/MessageService.compaction.test.ts`)
- `INV-CHAT-02` — Conversation list sorting applies the selected order in the main process before cursor pagination, using shared ICU/CLDR collation for names while preserving pin order and isolating `lastActivityAt` from renames. (Enforced by: `src/main/data/services/__tests__/conversationListSort.test.ts`, `src/shared/utils/__tests__/nameOrdering.test.ts`)
- `INV-CHAT-03` — `max_messages` windowing shares `src/shared/utils/contextSettings.ts` across main and Home UI, extending backward so a cut never opens on an assistant reply and treating malformed limits as unlimited. (Enforced by: `src/shared/utils/__tests__/maxMessagesWindow.test.ts`, `src/renderer/pages/home/messages/__tests__/contextWindowBoundary.test.ts`)
- `INV-CHAT-04` — Ordinary chat input-room budgeting (`resolveInputRoom`) subtracts only declared output reservations and floors remaining room to at least 20% of `contextWindow`; unknown or non-positive windows skip window-derived compaction without inventing a hidden default. (Enforced by: `src/main/ai/contextBuild/__tests__/resolveInputRoom.test.ts`, `src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.compaction.test.ts`)
- `INV-CHAT-05` — Context-length overflow recovery compacts once and retries only the failed model step before output commitment without replaying completed tool calls, failing open to the error surface instead of looping indefinitely. (Enforced by: `src/main/ai/runtime/aiSdk/params/features/__tests__/contextOverflowRecovery.test.ts`, `src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.overflow.test.ts`)

## Deprecated & Anti-patterns

- **No root chat barrel or generic `components/chat/adapters/` layer**: Historical target-architecture proposals did not land; import from the owning module under `components/chat/` or `pages/{home,agents}/messages/`.
- **No renderer-only list sorting**: Sorting only hydrated pages hides true first results across paginated slices; always sort in the main process before pagination.
- **No hidden default `contextWindow` or `maxInputTokens` budget input**: `model.maxInputTokens` does not establish a compaction budget, and unknown windows must skip window-derived compaction rather than assuming a default.
- **Do not retry a failed assistant reply to apply a new context boundary**: Retrying rebuilds history from the failed message's parent anchor (pre-boundary); send a new message after inserting the boundary instead.

## Documentation map

| Document | Scope |
| --- | --- |
| [Conversation Sorting, Composer Modes, and Ordinary Chat Context](./conversation-and-context.md) | Full sorting rules, Agent Plan/Goal/slash completion, next-prompt suggestions, context preferences, unknown-window matrix, and overflow recovery |
| [Composer Rich Clipboard](./composer-rich-clipboard.md) | Private clipboard format preserving composer tokens across copy/paste, restore rules, and ownership boundaries |
| [Message Tree](./message-tree.md) | Topic message-tree model: adjacency list, virtual root, sibling groups, invariants, delete semantics, and consumer contract |
| [AI Reference](../ai/README.md) | `AiStreamManager`, agent-session runtimes, tool approval, and stream persistence |
| [Data System Reference](../data/README.md) | Preferences (`chat.context_settings.*`), DataApi topic/message persistence, and composer draft cache keys |

## Default MCP servers for new assistants

In Settings > General, choose **Default MCP servers for new assistants**. The default is empty. New assistant creation includes an MCP Servers step showing the inherited selection before saving. Change or clear that selection for just the new assistant; it does not change the global default.

Only existing active servers are inherited. Deleted, inactive and browser-only servers are skipped without changing the saved preference. A failed preference read blocks creation until retry, rather than silently creating with an empty set. The reviewed selection is stable if another window changes the default while the wizard is open, and active state is checked again at creation. Existing assistants, copies and imports are unchanged.
