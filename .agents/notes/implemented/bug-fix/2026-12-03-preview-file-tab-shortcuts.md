# Agent Note: Ctrl+W inside the Files pane closes the document, not the conversation

Status: implemented

English | [中文](2026-12-03-preview-file-tab-shortcuts.zh.md)

## Problem

The Files pane of an agent conversation renders previewed documents in its own tab strip, but it never declared a command
focus scope and never registered a `tab.close` handler. `Ctrl+W` (`Cmd+W` on macOS) therefore resolved to the outer
tab-strip handler in `AppShell`, which closes the conversation tab while the document the user was reading stayed open.
The document tabs could only be closed with the tab cross or the tab context menu, and those close actions were not
assignable to shortcuts.

A focus scope alone does not cover HTML bodies in separate documents. The workspace HTML webview replays keys on the
host window, so the composed path omits the Files root. The restricted attachment iframe has no bridge to the host,
so the Files pane cannot receive the close key while that frame has focus.
Desktop testing also observed a host keydown targeting the document body while the webview held focus. Its path
bypassed the Files root. After forwarding a restricted iframe key, the original input also reached the host body.

## Decision

`ArtifactPaneView` now renders one `<CommandFocusScope rootRef>` root that covers both the empty and the populated
states, and the pane registers its close actions inside that scope:

- `tab.close` while a document tab is active closes the document through the same reducer path the tab strip uses. The
  handler is unregistered when no document is active, so the shortcut walks back up to the outer tab strip exactly as it
  does outside the pane.
- `preview.tab.close`, `preview.tab.close_others` and `preview.tab.close_all` are the pane's own commands, mapped from the
  existing `Close file`, `Close others` and `Close all` menu actions. Close file requires an active file, Close others
  requires an active file and more than one file, and Close all requires at least one file. The composer is outside the
  pane's scope. Within the pane, `when: '!input.focused'` blocks these bindings on the live editor's editable nodes,
  including nodes in an open shadow root. Assigned bindings can run from the read-only rendered body and tab strip.
  The shared `tab.close` binding still reaches the close path from the live editor.
- The existing webview bridge replays on the window with the focused guest element as its target. When the path contains
  no host element, scope lookup walks the connected host target's `parentElement` chain. When the path matches no
  registered root and the host keydown targets the document, body or document element, lookup can start from the
  connected webview or iframe that has focus. Both lookups share the keyboard boundary, inactive-scope and root fallback
  rules of an ordinary keydown.
- For restricted attachments, main shortcuts take priority. The host forwards only matching, enabled bindings for
  `tab.close` and the three file close commands, for a non-composing keydown outside DevTools with a focused frame under
  the named attachment child of the main frame. Once the owning window is identified, `ShortcutService` calls
  `preventDefault()` before forwarding to keep the original input from also reaching the host. The Files preview replays it
  only when the name matches and the connected iframe is still focused inside its active owning pane.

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
Shortcuts → General, unbound by default. The restricted iframe retains its script-less sandbox and CSP. Scope and
editable detection cover the host document and its open shadow roots. Editable controls inside guest documents are
outside this contract, and the iframe bridge is limited to HTML attachments in the Files pane.

## Verification

- Regression — `CommandFocusScope.test.tsx` and `ArtifactPaneContextMenu.integration.test.tsx` cover owner resolution for window replays, the keyboard layer boundary, repeated close, editable focus and WebviewHost replay with guest-owned Find.
- Regression — `keybindings.test.ts`, `ShortcutService.test.ts` and `HtmlFilePreview.shortcutBridge.test.tsx` cover preference matching, named-frame and command filtering, targeted delivery, stale focus and subscription cleanup. Native menu behavior for a real macOS attachment keystroke requires desktop verification.
