# Agent Note: Auto-collapse manually opened thinking at streaming and turn end

Status: implemented

English | [中文](2026-12-28-thinking-auto-collapse-turn-end.zh.md)

## Problem

With "Collapse Thought Content" (`chat.message.thought.auto_collapse`) enabled, a thought the user manually opened while it was streaming stayed open after streaming ended, and a reasoning group manually opened after the reasoning settled stayed open after the turn ended. The earlier owner note is sealed at [../../archived/bug-fix/2026-11-24-thinking-auto-collapse-sync.md](../../archived/bug-fix/2026-11-24-thinking-auto-collapse-sync.md); this note records the streaming-end and turn-end folds added on top of it. Two naive versions of those folds regressed other behavior: closing every reasoning-containing process group at turn end also closed mixed tool groups the user had opened to inspect tool results, and writing a closed choice for a thought that only ever appeared in the compact live preview left a phantom override that survived disabling auto-collapse.

## Decision

`ThinkingBlock` folds on the streaming-to-completed transition only when auto-collapse is on, the block is not rendered in the compact live preview (`CompactLivePreviewContext`, which already skips preference tracking), and the user actually opened it (`isExpanded`). Untouched blocks write no disclosure choice, so no phantom `false` can outlive a later preference change.

`MessagePartsRendererContent` arms the turn cycle in the message UI store (`thought-auto-collapse-armed`) while the turn is active and consumes the arm on completion, so a turn that finishes while the row is unmounted (topic switch, virtualization) still collapses on the next mount. The arm is kept while simplified presentation hides process details, and is discarded if auto-collapse is turned off. On consumption the reset folds only disclosures currently set to `true` — standalone `reasoning:*` choices and the inner reasoning of groups with an explicit outer choice (opened or closed by the user) — resolving scope-path keys by leaf suffix the same way `useMessageDisclosureState` does. Closing a group before the turn ends unmounts its `ThinkingBlock`, so its streaming-end fold cannot run; the turn-end reset therefore also folds the inner reasoning of an explicitly closed group, while groups with no explicit outer choice keep the settled-group lifecycle below. The outer `completed-process:*` choice folds only for pure-reasoning groups, mirroring the existing `reasoningOnly` predicate in `ProcessHistory` and `AddressedProcessSection` (`buildToolRenderItems(entries, messageId, true).length === 0`); mixed tool groups keep their outer and nested tool disclosures at turn end and fold only their inner reasoning. Groups with no explicit outer choice keep the settled-group lifecycle upstream owns. Manual toggles made after the turn ends are never armed and survive remounts.

## Alternatives considered

- Closing every reasoning-containing group at turn end: rejected because it hides explicitly opened tool steps and nested tool groups, contradicting the base contract that only pure-reasoning groups sync with the thinking preference.
- Folding unconditionally at streaming end: rejected because an untouched compact-preview block would gain a cached closed choice that wins over the expanded default after the user disables auto-collapse, since the compact preview deliberately skips preference reconciliation.
- Detecting the active-to-completed transition with a component ref: rejected because topic navigation unmounts the row, so a background turn end would be missed; the store-held arm survives unmounts.

## Consequences

A manual expand made while reasoning streams folds again at reasoning end when auto-collapse is on, including expands made in the full row; compact live previews never record a choice. A manual expand made after reasoning settles folds its inner reasoning at turn end, for pure-reasoning groups together with the outer group, and for mixed tool groups without disturbing the tool steps the user opened. Background turn ends collapse on the next mount. Toggles made after the turn ends, never-opened disclosures, and historical mounts that were never armed keep their existing behavior.

## Verification

- Regression — `ThinkingBlock.test.tsx`: a manually expanded block auto-collapses when streaming ends with auto-collapse on; an untouched compact live preview writes no `reasoning:*` choice and expands after auto-collapse is disabled.
- Regression — `MessagePartsRenderer.test.tsx`: pure-reasoning groups fold outer and inner at turn end (reopening the parent shows the inner thought folded); groups closed before turn end fold only their inner reasoning (pure groups reopen folded, mixed groups reopen with tools visible); mixed and intent-bearing tool groups stay open with tools visible while only the inner reasoning folds; background (unmounted) and simplified-presentation turn ends still consume the arm; never-opened keys gain no explicit choice.
- Regression — `pnpm vitest run src/renderer/components/chat/messages/blocks/__tests__/ThinkingBlock.test.tsx src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx`: both suites pass with the real disclosure hook behind the renderer test's thinking mock.
