---
description: Current chat-domain map covering shared renderer modules, page-owned adapters, rich clipboard, the message tree, and ordinary-chat context handling
sources:
  - packages/aiCore/src/contextOverflow.ts
  - packages/aiCore/src/core/context
  - src/renderer/components/chat
  - src/renderer/components/composer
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
  - src/main/ai/streamManager/context/compressionWindow.ts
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

The chat domain spans reusable renderer modules, page-owned adapters, composer UI,
and the main-process message tree. There is no root
`@renderer/components/chat` barrel or generic `components/chat/adapters/`
directory; consumers import from the module that owns the capability.

## Current ownership

| Path | Responsibility |
|---|---|
| `src/renderer/components/chat/messages/` | Shared message-list contracts, rendering, actions, tools, markdown, streaming, and list behavior |
| `src/renderer/components/chat/actions/` | Generic action descriptors/registry plus current topic and session action sets |
| `src/renderer/components/chat/{resourceList,shell,panes,flow}/` | Shared resource navigation, conversation shell, auxiliary panes, and topic-tree visualization |
| `src/renderer/components/composer/` | Shared composer surface and its Chat/Agent variants |
| `src/renderer/pages/{home,agents}/messages/` | Page-owned projections from business state into the shared message-list contract |
| `src/main/data/services/MessageService.ts` | SQLite-backed topic-message tree operations and invariants |

The repository previously carried target-architecture documents for a generic
adapter layer and root package barrel. Those APIs did not land; the current
reference set documents implemented behavior only.

## Conversation list sorting

The Chat and Agent conversation list menus expose separate Group by and Sort by
controls. Each domain saves its sorting choice across the sidebar and right
panel: Last updated, Date created, Name, or Manually. Automatic sorts support
ascending and descending directions. Grouping controls section placement; the
selected sort applies within each group, and pinned rows retain pin order.

Last updated uses conversation activity (`lastActivityAt`), so renaming or
reordering a conversation does not move it. Automatic sorting disables row
reordering. Manually enables supported group-local drops and preserves custom
order across activity changes and switches to other sorting modes. Collection
queries apply the selected order before cursor pagination.

Name sorting follows the application language using ICU/CLDR collation. It
compares numeric runs naturally (`2` before `10`), ignores case, distinguishes
accents and punctuation, and uses ascending id order for equivalent names in
both directions. Simplified Chinese uses pinyin; Traditional Chinese uses stroke
order. Japanese kanji are not automatically converted to readings. Mixed-script
titles use the selected locale's collation rules. Changing application language
starts a new localized page chain.

The main process sorts matching name/id metadata with the shared comparator
before hydrating the current page. This keeps database pagination and display
groups consistent without a native SQLite ICU extension. Name pagination reads
all matching name/id pairs per request; other modes retain SQL keyset pagination.

On first upgrade, missing sorting settings are inferred separately from active
Chat and ordinary Agent rows. A stored manual order that differs from creation
time descending selects Manually; otherwise the default is Last updated descending.
Equal creation timestamps do not imply a custom order. Existing sorting settings
are preserved, and initialization never rewrites conversation order keys.

## Agent mode controls

The Agent composer exposes Plan as an independent Quick Panel toggle on harnesses
that support it. Shift+Tab switches ordinary/Plan without changing the draft;
open-panel and prompt-variable navigation take priority. Plan is absent from the
composer's Permission Mode submenu. The toggle still saves the native Agent
permission mode (`plan` or `default`).

Goal is selected separately in the Quick Panel through the existing native
`/goal` command. Selection prefixes the draft once and leaves submission to the
user. Pi and Durable provide a static command entry; Claude uses its live SDK
catalog. Draft keywords and the input placeholder do not suggest modes.

At the start of an Agent draft, type a slash-command prefix to complete its name.
Command-name candidates display the session catalog's description. Candidates the
runtime identifies as Skills use the Skill icon and insert a removable Skill token.
The token preserves the original invocation in the submitted text. The Skills
picker shows the descriptions supplied by Cherry-managed skills.
A space after an exact command shows any first-argument candidates declared by
the active runtime. Tab, Enter, or clicking a highlighted candidate fills the
draft. Use the ordinary send action to run it. Escape closes the suggestions
and keeps the draft.

## Agent next-prompt suggestions

Agent session input can show one muted next-prompt suggestion after an observed
turn completes successfully. `agent.input.suggestions.enabled` defaults to
`true` and can be disabled under Settings → General → Prompt prediction.
Ordinary chat, message editing and reopening history do not generate suggestions.

Click the Tab badge, press Tab, or press the forward arrow (Right in LTR,
Left in RTL) to fill the draft without sending. Escape dismisses the suggestion
for that reply. Draft text, attachments and queued follow-ups hide the suggestion.
Clearing the draft makes it available again, even after accepting it.

The renderer keeps the latest completed prediction or dismissal per session in
memory. Returning to the session in the same window reuses it if the reply and
model still match. A new turn invalidates it. Predictions are separate from drafts
and session history. Quick panels, prompt-variable navigation, Shift+Tab and IME
composition keep their existing behavior.

Claude Code uses its native suggestion option and events, preserving the runtime's
suppression rules. Pi and Pi Durable predict from their effective native context,
including compaction, through a detached request that aborts tool calls using the active model
and the Claude Code suggestion instruction. No prediction is written to history or
submitted as an Agent turn. See [Agent Session Runtime](../ai/agent-session-runtime.md#next-prompt-suggestions)
for ownership and cancellation. Other runtimes retain the four-message text-only
fallback. Failures or unusable predictions leave the input unchanged.

## Ordinary persisted chat context

These settings, budgets, and recovery paths apply to ordinary persisted chat
topics. Agent/Work sessions resolve context differently and are out of scope.

### Defaults and overrides

The seven global preferences are defined in
`scripts/data-classify/data/target-key-definitions.json`; generated runtime defaults
live in `src/shared/data/preference/preferenceSchemas.ts`.

| Preference | Default | Effect |
|---|---|---|
| `chat.context_settings.enabled` | `true` | Master toggle for the context-build layer |
| `chat.context_settings.truncate_threshold` | `50000` characters | Size above which eligible oversized tool-output text or codec fields are offloaded into stored-output references; outputs with an exemption, or an offload that fails, keep their full content |
| `chat.context_settings.max_messages` | `null` (unlimited) | Selects the last N message rows, extending backward when the drop point would not begin on a user message, so the served history can exceed N; a valid compression window opts into round counting instead |
| `chat.context_settings.compress_window` | `null` (off) | Optional total round window B; when greater than the positive integer `max_messages` A, summarize the middle rounds and retain the latest A rounds verbatim |
| `chat.context_settings.compress.enabled` | `true` | Enables history compression when the context budget is exceeded |
| `chat.context_settings.compress.model_id` | `null` | Uses the current request model; a blank string also means no explicit pick, not a disabled compressor |
| `chat.context_settings.compress.threshold_percent` | `80` | Percentage of available input room used as the compaction trigger |

Per-assistant `contextSettings` overrides globals field by field in
`resolveContextSettings.ts`. `maxMessages` merges by property presence: an explicit
assistant `null` overrides a finite global limit. `thresholdPercent` is clamped
at merge time. `max_messages` is independent of the master toggle: it bounds how
much history is sent, not what happens on overflow.

The window and the `maxMessages` merge live in `src/shared/utils/contextSettings.ts`
so Home chat can show the same cut: `pages/home/messages/contextWindowBoundary.ts`
windows the loaded active path after the latest clear-context marker plus the next
user row, and the list draws a divider above the first message that request still
carries, or after the history when only the new message fits. Home shows the
prediction once the assistant settings are known and the topic is idle. If the
cut starts at the first loaded user row, Home checks the preceding row for a
context reset. A cut inside an unloaded page becomes visible when that page loads.
An assistant-level `compress.modelId` of `null` inherits the global selection instead of forcing the current request model.

### Optional compression window

The mode is off by default. General Settings exposes a compression-window switch and
round input. Enabling requires a positive recent-round limit A and total window B > A.
Invalid edits remain visible with an explicit error but are not persisted; changing or
clearing A cannot invalidate an enabled B. The recent limit is labeled in rounds while
the mode is active, and the description explains its per-request model cost and fallback.
The window controls remain outside the overflow-policy master switch.

The global `compress_window` preference and per-assistant `contextSettings.compressWindow`
use `null` to disable it. The assistant editor offers Custom, Off and Follow global;
these controls persist independently of the offload/compression override. An absent or
`undefined` assistant value inherits the global value; explicit `null` disables it.

With valid positive integer A = `maxMessages` and integer B = `compressWindow`
greater than A, history is counted in rounds. Each user row starts a round,
including all assistant continuations until the next user row. The current user
row counts as the newest round. The latest A rounds stay verbatim, the next
B minus A rounds become one summary, and older rounds are excluded. Short
histories need no summary. Disabled or invalid bounds retain the legacy
message-count behavior; they do not change `maxMessages` semantics globally.

`PersistentChatContextProvider` recomputes the middle summary per request using
the resolved compression model and its input/output budgets, using the smallest
declared request-model window only when the compressor has no declared window.
It does not cache the summary or modify source rows, including existing durable summary markers.
Those markers are not used in this mode because they can include excluded rounds.
Missing or disabled compression, unknown or insufficient summarizer input room,
empty summaries, and thrown errors log a warning and serve only the recent A
rounds. There is no successful-summary marker on that fallback.

On success, `read_file` and `fs_read` access is limited to the B-round window;
the summary names files and stored outputs in the summarized middle. On fallback,
access is limited to the actually served A rounds. This is separate from ordinary
budget-triggered compaction and does not apply to temporary Chat or Agent/Work
sessions. Settings controls and UI validation are implemented as described in
[the implemented Spec](../../../../.agents/notes/implemented/feature/2026-11-17-content-compression-window.md).

### Budget with a declared window

With a valid model `contextWindow`, `resolveInputRoom.ts` and
`PersistentChatContextProvider.ts` use token budgets:

```text
inputRoom = max(contextWindow - outputReservation, floor(contextWindow * 0.2))
trigger = floor(inputRoom * thresholdPercent / 100)
keptRecentBudget = floor(trigger * 0.375)
```

An unset `outputReservation` subtracts nothing, so `inputRoom = contextWindow`.
Request construction resolves the requested output limit in this order: explicit call override,
the model’s numeric custom parameter, assistant `maxTokens` when enabled, then `model.maxOutputTokens` only for
the Anthropic Messages endpoint. The assistant default has `enableMaxTokens = false`, so an assistant
that never enabled it contributes no reservation. Turn-start durable compaction resolves the
assistant and endpoint limits itself and uses the largest reservation across a multi-model send; the
in-loop hook additionally sees the call override. Neither compaction path passes the custom output
parameter.

The composer shows the context count saved on the active assistant reply when
the count and model window are available. Turn-start compaction uses the latest
saved count on the served path and estimates any newer messages. If the served
path has no saved count, it estimates the full served history.

Proactive compaction is attempted only when estimated history is **strictly greater** than
`trigger`, with context building and compression enabled and a compression model
resolved. The kept-recent fraction is `0.375` in `src/main/ai/constants.ts`.
`model.maxInputTokens` is not an input to these formulas; filling it alone does not
establish a compaction budget. Crossing the trigger does not guarantee that the
request fits: if no earlier prefix can be folded, history is served as-is.

The assistant editor warns when a selected compression model is missing from the local
catalog or cannot chat. This check does not query the provider. If summarization throws at
turn start or during a tool loop, the same progress marker settles as `failed` and warns
that the request continues without that fold. Only a fixed error category reaches the
marker. Empty summaries and unchanged histories settle as `skipped` without a warning.

Compaction can fail open. If the compression model cannot be resolved, the produced summary is
empty, or summarization throws, the turn-start durable-compaction stage serves the marker-applied
history unchanged. In the unresolved-model case, with context building and compression enabled and
a known request-model window, request construction still installs the sliding-window fallback
(`contextBuild.ts`); over-budget history may therefore lose its oldest turns before reaching
the provider. This fallback estimates the current history after tool-output truncation against the full configured
model window. It makes no separate deduction for requested output, the system prompt, or active tool
definitions, so that headroom is not reserved. An in-loop
summarization failure stops further in-loop compaction for that request and
lets it continue. Unless a valid compression window is enabled, a finite
`max_messages` also short-circuits turn-start durable compaction: the window
is computed over raw rows without applying existing compaction summaries, so the two settings do not
compose, although the in-loop hook can still run.

### Unknown model window

`contextWindow` is optional: custom, v1-imported, and catalog-less model rows can
omit it. `resolveContextWindow.ts` maps missing, non-finite, and non-positive
values to `null`. Window-derived budgets then skip instead of computing a number.
With the context-build layer enabled, the following behavior applies:

| Protection | Behavior without a known window |
|---|---|
| Turn-start durable compaction | Skipped with a warning log when durable compaction is otherwise eligible and no selected model declares a valid `contextWindow` |
| In-loop compaction | No compaction hook is installed for the request |
| Overflow recovery | Available if the selected compressor declares a valid window; otherwise skipped |
| Window-relative in-flight tool-output truncation | Disabled; the absolute `truncate_threshold` character limit still applies |
| Sliding-window fallback when no compression model resolves | Absent; it also requires a known window |
| `max_messages` | Still applies, independently of the master toggle |
| Persist-time tool-output trimming | Still applies at `truncate_threshold`; offloads individual oversized tool results, with per-tool exemptions and fail-open behaviour, so it is not a cap on total history |
| Attachment budgeting | Uses a valid `maxInputTokens` limit when available. If the budget cannot be computed, a fixed per-file character cap applies |

There is no hidden default window. If no selected runtime model declares a valid window, that request
has no window-derived compaction trigger, and it also runs without the in-loop hook. With unlimited
`max_messages` and no applicable boundary, ordinary text history has no window-derived application cap.
If the compressor has its own known window, a recognized provider overflow can still trigger recovery.

A custom row whose window field was left empty can still receive a window at read
time from the bundled catalog when its API model id matches: `ModelService.ts`
fills limit fields only while undefined. An empty field in the form does not by
itself prove that no window is in effect.

### Recovering from a context-length rejection

When context building and compression are enabled for a persistent Chat, a recognized context-length
provider error before a model step produces output triggers one in-loop compaction and retries that model
request. Completed tool calls are not replayed. If the request has no foldable history, compaction
fails, or the retried request also fails, the error is returned instead of retrying indefinitely.
The original conversation remains intact; this recovery's compacted view lasts for the current request.
Temporary chats, Agent sessions, and caller-owned contexts do not use this recovery path.

Summarization uses the compression model's window. Long inputs are summarized in ordered chunks,
including splitting an oversized text message when possible. A context-length rejection reduces the
chunk budget within a bounded retry limit. If a chunk cannot fit, or a summary is empty or truncated,
the fold fails without advancing the durable summary boundary. Existing tool-result and attachment
reduction still applies before summarization.

The shared matcher in `packages/aiCore/src/contextOverflow.ts` recognizes provider-message patterns such as
`context_length_exceeded`, `too many tokens`, `maximum context length`,
`context window`, `prompt is too long`, `input is too long`, and llama.cpp's
`exceeds the available context size`. Both overflow recovery and
`src/shared/utils/errorCategory.ts` use it. Recovery accepts HTTP 400 and statusless
provider errors, including a stream error whose structured code identifies the overflow.
The provider adapter classifies these errors before compaction and model retry.
Authentication, quota, and rate-limit failures do not trigger compaction.
The error toast offers one action for that category: `trimContext`, wired in
`src/renderer/utils/errorToast.ts` and handled in `useChatRuntimeState.ts`.

The action invokes `useChatWriteActions.ts` to insert a **context-boundary marker**
as a synthetic user message, a child of the current active node. Earlier messages stay in the topic and remain visible. A request whose anchor path
contains the boundary excludes the marker and everything before it before the rest
of history processing runs, so the boundary shrinks the request without deleting
earlier messages.

The action is unavailable without an active node, while a boundary operation is
already in progress, and while a turn is opening, streaming, awaiting approval, or
persisting, or while history is loading. The general clear-context action
removes the marker when the active node is already a boundary, rather than adding
a second marker. The error-toast handler refuses to run on an existing boundary.

**After establishing the boundary, send the question again.** Retrying the failed
assistant message does not pick up the new boundary: `PersistentChatContextProvider.ts`
rebuilds history from that message's parent anchor, so the retry re-sends the
pre-boundary history (settings resolution and compaction do run again for it). This
manual recovery path does not itself perform an automatic retry or compaction.

## Documents

| Document | What it covers |
|---|---|
| [Composer Rich Clipboard](./composer-rich-clipboard.md) | Private clipboard format that preserves composer tokens across copy/paste, its restore rules, and ownership boundaries |
| [Message Tree](./message-tree.md) | The topic message-tree model: adjacency list, virtual root, sibling groups, invariants, delete semantics, consumer contract |
