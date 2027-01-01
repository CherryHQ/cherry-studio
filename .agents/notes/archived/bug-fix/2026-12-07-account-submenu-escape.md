# Agent Note: Close only the account submenu on Escape

Status: implemented

English | [中文](2026-12-07-account-submenu-escape.zh.md)

## Problem

The sidebar account menu is a Radix `DropdownMenu`. Radix's `MenuSubContent` handles `Escape` by calling the root menu's `onClose`, so pressing `Escape` inside the `Help` or `Appearance` submenu closed the whole account menu and returned focus to the avatar. `ArrowLeft` already closed only the submenu, because it calls `onOpenChange(false)` on the sub content and focuses the sub trigger instead of closing the root.

`MenuSubContent` also hard-codes `onCloseAutoFocus` to `preventDefault()`, so closing a submenu programmatically does not restore focus by itself: without an explicit `focus()` the focus falls to `document.body`.

## Decision

`HelpMenu` and `AppearanceMenu` own the submenu open state (`useState`) and a ref to their `DropdownMenuSubTrigger`. Both pass an `onEscapeKeyDown` handler to `DropdownMenuSubContent` that calls `event.preventDefault()` (which stops Radix from closing the root menu), closes the submenu, and focuses the trigger. The `if (!open) return` guard keeps the handler inert while the submenu is already closed.

The scope is these two submenus. The shared `packages/ui` primitives are untouched.

## Alternatives considered

- Changing `DropdownMenuSubContent` in `packages/ui` to close only its own submenu would change six other `DropdownMenuSub` call sites and split `ContextMenuSub` from `DropdownMenuSub` behaviour; that is a product decision for the whole app, not a bug fix.
- Adding an opt-in prop to the shared primitive adds API surface for two call sites that can each express the behaviour in a few lines.
- Patching the Radix dependency pins a fork for behaviour Radix exposes through `onEscapeKeyDown`.

## Consequences

Escape inside `Help` / `Appearance` closes the submenu and returns focus to that item, with the account menu still open; a second Escape closes the account menu and returns focus to the avatar. The account menu is now partially controlled by its children, which is the same shape Radix documents for submenu keyboard behaviour. Other submenus in the app keep the Radix default (Escape closes the whole menu). Not verified on Windows or Linux.

## Verification

- Regression — `src/renderer/components/layout/__tests__/AppearanceMenu.test.tsx`: Escape inside the appearance submenu closes the submenu, keeps the account menu open, keeps the selected theme, returns focus to the `Appearance` trigger, and does not call `onRequestClose`. Fails before the change.
- Regression — `src/renderer/components/app/__tests__/Sidebar.test.tsx`: the same assertions for `Help` through the real sidebar, plus a second Escape that closes the account menu and returns focus to the avatar. Fails before the change.
- macOS — real Electron build driven with Playwright: with the submenu item focused, `Escape` left one open menu (`Account menu`), focus on the `Help` / `Appearance` item with `aria-expanded="false"`; with the change reverted the same probe ended with no open menu. Screenshots captured for both submenus.