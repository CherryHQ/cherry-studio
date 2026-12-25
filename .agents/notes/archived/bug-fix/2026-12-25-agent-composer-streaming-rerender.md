# Agent Note: Keep agent composer inputs stable during streaming replies

Status: implemented

English | [中文](2026-12-25-agent-composer-streaming-rerender.zh.md)

## Problem

`useAgentChatRuntimeState` merges each streamed reply chunk into `displayMessages`, a fresh array on every chunk, and `AgentChat` re-renders on every projection update. `AgentChatSessionCenter` passed that array as `messages` to the memoized `AgentComposerSlot`, so the fresh reference defeated the memo and re-rendered the composer subtree (model selector, reasoning effort control, context-usage meter and input surface) on every token. Two further props crossed the same memo boundary per chunk: `resendEditedMessage` depended on the persisted message array, and `AgentChat` passed an inline `onModelSelect` arrow.

## Decision

`AgentComposer` no longer receives `messages`. `useAgentChatRuntimeState` owns the composer's message-derived inputs and exposes narrow, stable values instead:

- `suggestSubscriptionModel`: boolean derived from the merged conversation messages.
- `queuedSessionDeliveries`: accepted cross-session deliveries derived from the persisted or optimistic user messages (live replies are assistant-only) and stabilized by value, so streamed chunks and assistant-row persistence keep the same array reference.
- `promptSuggestionMessages`: the merged messages only while idle, `undefined` while a reply streams, because prompt suggestions never apply to an in-progress turn.

`AgentComposerSlot` and `AgentComposer` accept those three props; edit mode and callers that never supplied messages keep their current suppression. `resendEditedMessage` reads the latest persisted messages through the existing ref instead of depending on them, and `AgentChat` memoizes its model-select callback. With all composer props equal across chunks, the `AgentComposerSlot` memo holds. Context usage, cost and compaction still update from their own cache subscriptions at turn and step boundaries.

## Alternatives considered

- Wrap `AgentComposer` and its controls in `React.memo` while still passing `messages`: the message array and the subscription suggestion still change every chunk, so the memo would sit below the churning input.
- Derive the narrow values inside `AgentComposerSlot`: the slot would still re-render per chunk, and its composer context and launch options would keep handing fresh values to the composer subtree.
- Pass only the latest message id: drops the prompt-suggestion context and delivery data and still requires message text once the turn settles.

## Consequences

Streamed reply chunks no longer re-render the agent composer. Composer updates follow turn start and end, composer-local state, and explicit conversation summaries. A future composer need that depends on conversation messages must be exposed as a stable narrow value from `useAgentChatRuntimeState` (or another owner above `AgentComposerSlot`) rather than by forwarding `messages`. The context-usage meter and cost summary still refresh on their own cache events.

## Verification

- Regression — render-count probe mounting `useAgentChatRuntimeState` and the real `AgentComposerSlot` in jsdom with a counting `AgentComposer` stub: one initial render plus 20 streamed reply chunks (with one persisted-part update mid-stream) on a session carrying an accepted cross-session delivery. Baseline `origin/main` (`697f757b89ba`) rendered the composer 42 times (2 initial, 2 per chunk); the candidate rendered it once total. Five runs per side, all identical.
- Regression — `src/renderer/pages/agents/__tests__/useAgentChatRuntimeState.test.tsx`: a streamed chunk keeps `queuedSessionDeliveries` reference-identical, keeps `promptSuggestionMessages` undefined and `suggestSubscriptionModel` false; settling exposes the prompt-suggestion messages; a non-subscription auth failure sets `suggestSubscriptionModel` true. Fault injection (passing `displayMessages` while streaming, dropping delivery stabilization, forcing `suggestSubscriptionModel = false`) failed the intended assertions.
- Regression — `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx`: the subscription notice switches the session model when `suggestSubscriptionModel` is set and stays hidden while `canChangeModel={false}`; prompt-suggestion gating uses `promptSuggestionMessages`.
- `pnpm typecheck:web`, scoped `oxlint --deny-warnings` and `oxfmt --check`, `pnpm docs:check`, and the renderer suites (`src/renderer/pages/agents/__tests__`, `AgentComposer.test.tsx`, `SelectionAgentConversation.test.tsx`) passed.
