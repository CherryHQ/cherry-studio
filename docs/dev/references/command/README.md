---
description: Current command-backed action model across shared definitions, renderer and main handlers, keybindings, and menus
sources:
  - src/shared/types/command.ts
  - src/shared/types/shortcut.ts
  - src/shared/utils/command
  - src/shared/utils/shortcut.ts
  - src/main/services/CommandService.ts
  - src/main/services/ShortcutService.ts
  - src/main/services/AppMenuService.ts
  - src/main/services/nativePopupMenu.ts
  - src/renderer/components/command
  - src/renderer/hooks/command
  - src/renderer/services/command
  - src/renderer/utils/command.ts
---

# Command System

English | [中文](README.zh.md)

The command system coordinates application actions needing a stable identity across shortcuts, menus, or command-aware controls. Actions are registered as `CommandId`s and dispatched to handlers owned by the main process or a renderer window.

Component-local keyboard behavior (text editing, list navigation, closing a transient surface) stays local; an action belongs here when multiple trigger surfaces or configurable shortcuts invoke the same behavior. See [Command System — Usage](./command-usage.md) for consumer APIs and steps for adding a command.

## Ownership & ACL

- **Shared definitions & resolution** (`src/shared/types/command.ts`, `src/shared/utils/command/`): Pure shared code (no Electron or React) owning `COMMAND_DEFINITIONS`, `KEYBINDING_RULES`, and `ContextKeyService`; persisted defaults live in generated `shortcut.<commandId>` Preferences (`scripts/data-classify/data/target-key-definitions.json`).
- **Main-process runtime** (`CommandService`, `ShortcutService`, `AppMenuService`, `nativePopupMenu.ts`): Owns main handler execution, `enablement` checks, window-local and OS-global shortcuts, macOS `app.menu`, and native popup model validation.
- **Renderer runtime** (`@renderer/components/command`, `@renderer/hooks/command`, `src/renderer/services/command/`): Owns per-window `CommandFocusScope` dispatch, `MenuRegistryService`, and `UiPluginRegistry`-published plugin contribution indices; `packages/ui` exposes `KeyboardLayerProvider` without depending on renderer command services.
- **Surface ownership**: Business surfaces keep their own state and register handlers via `useCommandHandler` or `CommandService`; component-local editing and navigation remain outside the command registry.

## Invariants

- `INV-COMMAND-01` — Every built-in command with a keybinding keeps a matching `shortcut.<commandId>` Preference schema default aligned with `COMMAND_DEFINITIONS`. (Enforced by: `src/shared/utils/command/__tests__/keybindings.test.ts`, `src/shared/utils/command/__tests__/definitions.i18n.test.ts`)
- `INV-COMMAND-02` — Renderer keyboard dispatch routes exclusively through the event path's nearest active `CommandFocusScope`; a scope claiming a command without an enabled handler blocks ancestor fallback, and dialogs/menus isolate keyboard layers unless a root handler opts in with `allowInKeyboardLayer: true`. (Enforced by: `src/renderer/components/command/__tests__/CommandFocusScope.test.tsx`, `src/renderer/components/command/__tests__/CommandFocusLayers.test.tsx`)
- `INV-COMMAND-03` — Plugin command, menu, and shortcut contributions are validated and published atomically as one window index; replacement timeout fallback is permitted only before dispatch so an already-started handler never duplicates side effects. (Enforced by: `src/renderer/services/command/__tests__/contributions.test.ts`)
- `INV-COMMAND-04` — Main-process command execution enforces `enablement` context predicates before running handlers and validates renderer-supplied native popup models before rendering. (Enforced by: `src/main/services/__tests__/CommandService.test.ts`, `src/main/services/__tests__/nativePopupMenu.test.ts`)

## Deprecated & Anti-patterns

- **No hand-editing `preferenceSchemas.ts`**: Declare `shortcut.<commandId>` in `scripts/data-classify/data/target-key-definitions.json` and regenerate via `pnpm data:generate`.
- **No deep internal imports or manual shortcut formatting**: Import from `@renderer/components/command` and `@renderer/hooks/command` barrels; use `CommandTooltip`, `CommandHint`, or `useResolvedCommand` instead of reading shortcut Preferences directly.
- **No moving business state into command runtime or DOM-scanning focus**: Keep state on the owning surface and pass `active={false}` for hidden mounted scopes instead of scanning dialog/menu DOM or ancestor styles.
- **No assuming reserved `MenuLocation`s are wired**: Verify live call sites before extending `builtinMenus`, and never invoke built-in fallbacks after a plugin replacement handler starts.

## Core model

```text
command definition ──┬── optional keybinding ──▶ main or renderer dispatcher
                     ├── optional menu entry ──▶ main or renderer menu adapter
                     └── command-aware UI ─────▶ main or renderer handler
```

- `COMMAND_DEFINITIONS` declares each command's identity, translation keys, process scope, optional enablement expression, and optional keybinding.
- `KEYBINDING_RULES` and registered command/keybinding lookups derive from those definitions.
- Renderer surfaces register handlers with `useCommandHandler` in their nearest `CommandFocusScope`; main-process handlers live in `CommandService` and delegate to the owning service.
- `MenuRegistryService` groups and orders built-in, view, and plugin entries together. The window host validates a plugin's commands, menus, and shortcuts before publishing one [index](../../../../src/renderer/services/command/contributions.ts) (including `ctx.commands.register()` calls during setup). Only the window's `UiPluginRegistry` can replace the index; readers cannot register entries separately. A `plugin.<pluginId>.<id>` command can activate its handler on first dispatch; replacement timeout fallback is allowed only before dispatch, since running the built-in after start could duplicate side effects.

The registry owns command metadata, while shortcut persistence has a generated Preference entry. Every built-in command with a keybinding therefore has two distinct declarations:

| Concern | Owner |
| --- | --- |
| Identity, scope, context rules, platform overrides, additional bindings | `src/shared/utils/command/definitions.ts` |
| Persisted default binding and enabled state | `shortcut.<commandId>` in `src/shared/data/preference/preferenceSchemas.ts` |

Keep the generated Preference schema aligned with the command definition; see [Adding a command](./command-usage.md#adding-a-command).

## Code layout

The implementation follows the repository's type-by-domain layout rather than a single `command/` feature directory.

### Shared contracts and logic

| Path | Responsibility |
| --- | --- |
| `src/shared/types/command.ts` | Command, keybinding, context-expression, and menu contracts |
| `src/shared/types/shortcut.ts` | Shared shortcut preference/result types |
| `src/shared/utils/command/definitions.ts` | Command definitions and derived registries |
| `src/shared/utils/command/keybindings.ts` | Effective binding resolution, matching, accelerators, and conflict detection |
| `src/shared/utils/command/contextExpr.ts` | Context-expression parsing/evaluation and `ContextKeyService` |
| `src/shared/utils/shortcut.ts` | Shortcut token normalization, event conversion, and display formatting |

These modules are pure shared code importing neither Electron nor React.

### Main-process runtime

| Path | Responsibility |
| --- | --- |
| `CommandService.ts` | Main handler registry, enablement checks, execution, and native-popup IPC registration |
| `ShortcutService.ts` | Window-local main shortcuts and OS-global shortcuts, both delegated to `CommandService` |
| `AppMenuService.ts` | macOS application menu; command-backed entries coexist with Electron roles and custom actions |
| `nativePopupMenu.ts` | Validates and renders renderer-supplied native popup models |
| `menu/adapters/nativeMenuAdapter.ts` | Converts resolved command/custom items into Electron menu templates |

### Renderer runtime

| Path | Responsibility |
| --- | --- |
| `src/renderer/components/command/` | Providers, command-aware controls, context menus, and popup menus |
| `src/renderer/hooks/command/` | Focus scope registry, handler registration, context keys, resolved command state, and shortcut settings data |
| `src/renderer/services/command/` | Per-window command, keybinding and menu registration, context key subscriptions and overlays |
| `src/renderer/utils/command.ts` | Pure renderer display-state and shortcut-label helpers |
| `packages/ui/src/components/primitives/keyboard-layer.tsx` | Generic UI interaction-layer lifecycle adapted to renderer command boundaries |

`CommandContextKeyProvider` and `CommandProvider` mount in main and subwindow roots; other renderer windows do not currently host the renderer command runtime.

## Keybindings and context

`CommandScope` supports `main`, `renderer`, and `both`:

- Renderer bindings are handled by the window-level `CommandProvider` and resolve only when the event's active focus scope finds an enabled handler.
- Non-global main bindings run through `before-input-event` on the main window and attached webviews.
- Main bindings marked `global: true` register with Electron's `globalShortcut` and can fire while unfocused.

`enablement` gates the command itself; a keybinding's `when` expression gates that trigger. Context expressions evaluate against process-appropriate context: Preference-backed feature flags in main, and the event scope's local, inherited, and window-root values in the renderer. `CommandFocusScope` is a renderer focus boundary, distinct from process-level `CommandScope`.

Each built-in keybinding resolves its `shortcut.<commandId>` Preference and falls back to its declared default; platform-specific defaults and `additionalBindings` come from the command definition. Settings lists configured bindings and treats `editable: false` rules as fixed. A keyboard-only `when` condition does not hide a configured shortcut from settings or its label from a menu; platform support, command enablement, and user shortcut enable switches still apply.

A renderer rule may use `yieldSharedDefaultTo` to share its shipped primary
shortcut with another renderer command. If both can handle that key, the named
command wins. Distinct rebindings still work, and collisions on other bindings
are still reported in Settings.

## Dispatch flows

### Renderer keyboard

`keydown` → event path's nearest registered focus scope → scoped context and shortcut normalization → matching command and scoped handler → that same handler.

The renderer matches built-in and plugin bindings in registration order, except
for explicitly shared defaults.
A built-in binding takes priority when its effective shortcut matches and the
scope has an enabled handler; a disabled or remapped binding leaves the key
available to later candidates. If the selected handler rejects the event, the
renderer leaves it untouched.

Sibling scopes never compete by registration order. A scope owning a command without an enabled handler blocks fallback to an ancestor registration. Inactive or detached scopes cannot execute; unclaimed commands may resolve through parent scopes to the window root.

No-modifier shortcuts are ignored inside input, textarea, select, or inherited contenteditable surfaces. Modified shortcuts can still resolve, with `input.focused` available to `when` conditions. Resource deletion excludes editable focus. The event is prevented only after one executable candidate and its event predicate accept it.

Dialogs and menus register keyboard layers through their actual open/close lifecycle, including focus restoration. Their scope inherits window-root context rather than the invoking list's context and does not inherit root handlers unless they opt in with `allowInKeyboardLayer: true`; its own scoped commands remain available and nested layers release independently. Native popups use the same boundary policy without requiring a DOM node.

Component programmatic calls use their bound runtime scope; window-root calls stay root-scoped. They do not apply keyboard-only `when` or event predicates. See [focus scopes and lifecycle](./command-usage.md#focus-scopes-and-lifecycle) for surface integration and retained-tab activation.

### Main keyboard

- Window-local: main window or attached webview `before-input-event` → `ShortcutService` → `CommandService.execute`.
- Global: Electron `globalShortcut` → `ShortcutService` → registered main handler.

### Menus

- On macOS, `AppMenuService` owns the application menu template, including command labels, accelerators, Electron roles, and custom entries.
- `CommandContextMenu` and `CommandPopupMenu` combine resolved command contributions with caller-provided custom items.
- `menu.presentation_mode` selects Cherry or native rendering for eligible renderer menus; `app.menu` and `tray.menu` always resolve to native mode.
- For a native popup, main-process commands execute in `CommandService`, while renderer commands and custom item IDs return to the renderer caller. Renderer adapters retain the invoking scope, target element, and renderer handler across the async popup, refusing a detached/inactive origin, disabled handler, or changed/disposed registration rather than selecting whichever list has focus when the popup closes.

The `MenuLocation` type includes reserved locations. A location existing in the type or in `builtinMenus` does not alone prove a product surface currently consumes it; check call sites before extending it.
