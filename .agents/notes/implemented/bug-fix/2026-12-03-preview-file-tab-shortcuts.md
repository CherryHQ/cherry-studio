# Agent Note: Ctrl+W inside the Files pane closes the document, not the conversation

Status: implemented

English | [中文](2026-12-03-preview-file-tab-shortcuts.zh.md)

## Problem

The Files pane of an agent conversation renders previewed documents in its own tab strip, but it never declared a command
focus scope and never registered a `tab.close` handler. `Ctrl+W` (`Cmd+W` on macOS) therefore resolved to the outer
tab-strip handler in `AppShell`, which closes the conversation tab while the document the user was reading stayed open.
The document tabs could only be closed with the tab cross or the tab context menu, and those close actions were not
assignable to shortcuts.

## Decision

`ArtifactPaneView` now renders one `<CommandFocusScope rootRef>` root that covers both the empty and the populated
states, and the pane registers its close actions inside that scope:

- `tab.close` while a document tab is active closes the document through the same reducer path the tab strip uses. The
  handler is unregistered when no document is active, so the shortcut walks back up to the outer tab strip exactly as it
  does outside the pane.
- `preview.tab.close`, `preview.tab.close_others` and `preview.tab.close_all` are the pane's own commands, mapped from the
  existing `Close file`, `Close others` and `Close all` menu actions. They are eligible only while the pane owns the focus
  scope (two or more documents for the last two) and only while the open document is valid, so they stay off while focus
  sits in the composer, the editor or the rendered preview.

All four handlers share the existing close helpers, so `Close file`, `Close others` and `Close all` keep their current
behaviour, including the dirty-draft confirmation and the tab fallback after a close.

## Alternatives considered

- Register the pane commands on `TabRouteSlot`'s scope. That scope also hosts the composer, so a user-assigned `Close all
  files` binding would fire while typing in the composer.
- Detect the active document with `overlaySelection !== null`. That value is a preview state, not the tab identity the
  close helpers need, and it stays set while the pane renders an empty workspace.
- Give the pane its own close implementation. The tab strip already drains tabs after a close; a second implementation
  would drift on the last-tab and dirty-draft rules.

## Consequences

`Ctrl+W` inside a document tab now closes that tab, and repeats until the pane has no document, after which the shortcut
reaches the outer tab strip again. `Close file`, `Close others` and `Close all` become assignable shortcuts in Settings →
Shortcuts → General, unbound by default. The pane's root element, split layout and `ResizeObserver` threshold are
unchanged; only the empty state moved inside the shared root so that the focus scope covers it.

## Verification

- Regression — `pnpm test:renderer` over the pane and command suites (9 files, 262 tests): the shortcut closes the focused document, repeats until the pane is empty, then reaches the outer tab strip; `Close others`/`Close all` eligibility, composer and editor exclusions, and the walk-up to the outer handler are covered.
- Regression — Manual desktop replay on Windows (`Ctrl+W`) is not captured: the development app launches on this machine, but the pane's multi-tab setup could not be driven over CDP, so the manual steps are recorded in the pull request instead.
