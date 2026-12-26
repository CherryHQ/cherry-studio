# Agent Note: Composer input history recall

Status: implemented

English | [中文](2026-10-28-composer-input-history-recall.zh.md)

## Problem

Plain Up/Down recalls previously sent composer text when the draft is empty, fully selected, or the caret reaches the existing history boundary. Users need to choose whether those keys intercept history navigation without changing stored history or ordinary movement inside text.

## Decision

`chat.input.history_recall` has three values: `arrow` uses plain Up/Down, `ctrl_arrow` uses the platform primary modifier with Up/Down, and `off` relinquishes history interception. The default remains `arrow` to preserve existing behavior for users who do not change the setting. The searchable Appearance input setting is independent of send, newline, and steer shortcut exclusions.

Both composer surfaces express the chord as an existing shortcut binding, using `CommandOrControl` for the platform primary modifier. `matchesComposerShortcut` normalizes arrow names and requires exact binding equality, rejecting additional modifiers. Only the chord boundary knows the policy values; the pure navigation guard receives a required boolean. Composition, QuickPanel visibility, selection, and boundary eligibility retain their existing rules.

The runtime reads the latest policy through a ref updated in its existing layout effect, so changing the setting updates the retained keyboard handler without recreating the editor. The lazy fallback uses the same guard but keeps its existing textarea boundary predicate; it does not attempt ProseMirror visual-line measurement.

## Alternatives considered

- Route history through the command/shortcut system: rejected because `handleKeyDown` in [CommandProvider.tsx](../../../../src/renderer/components/command/CommandProvider.tsx) skips unmodified shortcuts when an editable target is focused, and `RendererCommandContextKey` in [useCommandContext.ts](../../../../src/renderer/hooks/command/useCommandContext.ts) declares no composer-focus context key. Changing that system would broaden this feature beyond composer history.
- Parse modifier flags locally: rejected because the existing matcher already owns platform normalization and exact chord matching.
- Change the default or promise caret movement when disabled: rejected. Existing users retain plain arrows, and disabling only relinquishes history interception; the editor and other handlers still own caret behavior.

## Consequences

History storage and draft restoration remain unchanged. The user can avoid plain-arrow interception or disable recall entirely. Only successful history navigation prevents the default event; the runtime also preserves its existing propagation stop, while the fallback does not add one. The two surfaces retain their different boundary capabilities.

## Verification

- Regression — Targeted renderer Vitest run: 5 suites, 306 tests passed, 0 failed (`useInputHistory.test.ts`, `ComposerSurface.test.tsx`, `ComposerSurface.historyRecall.test.tsx`, `ChatPreferenceSections.test.tsx`, `searchEngine.test.ts`).
- Regression — Short-circuit probe (`ComposerSurface.test.tsx -t "skips endOfTextblock"`): failed before short-circuiting (`3 failed`: `view.endOfTextblock` called once for `off`/`{}`, `arrow`/`{shiftKey:true}`, and `ctrl_arrow`/`{}`); passed after (`3 passed | 193 skipped`).
- Regression — `pnpm i18n:check` passed (161,922 translations). `pnpm i18n:unused:check` failed before removing `settings.messages.input.enable_quick_triggers` (1 unused renderer key) and passed after (0 unused keys: renderer 7,935, main 436, file-preview 44).
- Regression — `pnpm typecheck:e2e` passed (0 errors). After `pnpm run build:agent-runtimes`, `pnpm typecheck:web` reported 0 errors in PR-touched files and 3 pre-existing errors in unrelated files (`AssistantHistoryRecords.tsx`, `useSessionItemMenuActions.ts`, `Topics.tsx`). Changed-file `oxfmt --check` and `pnpm lint` (`oxlint --deny-warnings` plus `check:case-collisions` on 16,741 tracked files) passed.
- Acceptance — Real Electron smoke run of `tests/e2e/smoke/composerInputHistory.test.ts` (isolated profile, English UI, rebuilt `out/`): failed before the rework at `chooseRecall` waiting 30s for the removed sidebar Settings button; passed after adopting `openSettings`, `launchSmokeElectron`, `closeElectronApp`, and renderer entry path selection (`1 passed`, 13.4s test / 13.7s total).
