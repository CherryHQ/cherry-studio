# Agent Note: Popup menu and popup select keyboard accessibility

Status: proposed

English | [中文](2026-11-29-popup-menu-keyboard-accessibility.zh.md)

## Problem

Popup menus built from `Popover` + `MenuList` lost their keyboard behavior in the v2 UI migration ([#25724](https://github.com/CherryHQ/cherry-studio/issues/25724)). `MenuList` is a styled `div` and `MenuItem` a plain `button`: no `menu`/`menuitem` roles, no arrow-key, Home/End or typeahead navigation, no roving focus. Only Tab moves between items. Several of these menus were keyboard-usable before the migration through antd `Dropdown`/`Menu` (rc-menu provides the roles and navigation), so this is partly a regression (#15186, #14940, #14567). The issue enumerates the affected sites on current main: twelve `MenuList`-inside-`PopoverContent` menus, three `PopoverContent` menus with plain buttons, one hand-rendered floating menu, and six popup selects with the same keyboard gap under the listbox pattern. `DataSourcePanelHeader.tsx` is worse than missing: it sets `aria-haspopup="menu"` and menu roles by hand, so assistive technology announces a menu whose keyboard behavior does not exist, and it cancels Popover's auto-focus handling. The `CompactMenu` story presents the semantics-free `Popover` + `MenuList` pairing as the recommended pattern, which is how it keeps spreading.

## Proposal

Fix the primitives first, then migrate the exceptions. Menus and selects are different patterns and stay separate: menus get the WAI-ARIA menu pattern, selects get the listbox pattern.

1. Add an opt-in menu mode to `MenuList`/`MenuItem` (`packages/ui/src/components/composites/menu-list/`). In menu mode the list renders `role="menu"` with `menuitem` children, manages roving tabindex, and handles ArrowUp/ArrowDown, Home/End and single-character typeahead. The default rendering stays a plain in-page list: the settings sidebar, DataSettings, ChannelsSettings and FileSidebar use `MenuList` as an in-page list and must not gain menu semantics. Popup call sites opt in explicitly. Escape, outside-click close and focus return to the trigger remain Popover's (Radix) behavior, which already works. This one change fixes every `Popover` + `MenuList` popup menu at once, including the regression sites.
2. Migrate the three `PopoverContent`-with-plain-buttons menus onto the fixed primitives: `UserProfileEditor.tsx` uses menu-mode `MenuList` for its avatar action menu, with the emoji picker as its own dialog surface (`UserAccountPanel.tsx` moves to `DropdownMenu` in step 3); `YamlFrontMatterNodeView.tsx` reuses `buildPropertyMenuItems` through `CommandPopupMenu` instead of its second hand-written copy, so the click menu and the right-click menu share one model. `EnvironmentDependencies.tsx` (`UrlPresetField`) already builds on `SelectDropdown`, so it is covered by the listbox work in step 5 instead of this step. The hand-rendered `ActionMenu.tsx` (pointer-anchored) adopts menu-mode `MenuList` inside its existing portal.
3. Move the menus that open from inside another menu to `DropdownMenu` (`packages/ui/src/components/primitives/dropdown-menu.tsx`, Radix Menu): the `UserAccountPanel` account menu becomes a `DropdownMenu` (root, rows) and `AppearanceMenu` and `HelpMenu` become its `DropdownMenuSub`s, and `HeaderNavbar.tsx`'s nested items map to `DropdownMenuSub`. Nested focus and typeahead come from Radix. Single-choice filter and sort menus (NotesSidebarHeader, McpServersList filter) use `DropdownMenuRadioGroup`/`DropdownMenuRadioItem` or menu-mode `MenuList` with `menuitemradio`, matching what the control announces.
4. Repair `DataSourcePanelHeader.tsx` to match what it announces: adopt the menu-mode behavior and stop cancelling Popover's auto-focus, or drop the hand-set roles. The spec choice is to adopt the behavior.
5. Popup selects get the listbox pattern, per control: `Selector.tsx` (combobox + listbox + option with aria-activedescendant, ArrowUp/Down, Home/End, typeahead; fixes all 15 call sites), `SelectDropdown` (listbox roles, aria-selected, arrow keys), `LanguagePicker.tsx` and `VertexAiSettings.tsx` (wire arrow keys into their existing listbox markup), `TerminalConfigPanel.tsx` history rows (listbox roles plus arrow navigation), and the `EmojiPicker` grid in `TranslateSettings.tsx` (`role="grid"` with two-dimensional arrow navigation, `aria-selected` on the current emoji).
6. Update the `CompactMenu` story to present the menu-mode pairing with its semantics, so the copied pattern is the accessible one.

All keyboard behavior is covered by unit tests with jsdom focus assertions; no Electron interaction check is required by this Spec, though a manual pass on one menu and one select is recommended before release.

## Alternatives considered

- Migrate every popup menu to `DropdownMenu` directly: rejected as the sole strategy. It rewrites 22 call sites to close a gap that one primitive upgrade closes for twelve of them, and it changes menu styling and behavior (portal, typeahead timeouts) at every site at once. DropdownMenu remains the right tool specifically for menus nested inside other menus (step 3).
- Leave Tab-only navigation and document it: rejected. This is a regression from antd behavior, and `DataSourcePanelHeader` already promises menu semantics to assistive technology.
- Add the menu behavior to `MenuList` unconditionally: rejected. In-page lists must keep plain list semantics; unconditional roles would misannounce the settings sidebar as a menu.

## Acceptance criteria

- AC1 — Menu mode on `MenuList`/`MenuItem` provides `menu`/`menuitem` roles, roving tabindex, ArrowUp/ArrowDown, Home/End and typeahead, with unit tests; default in-page rendering is unchanged (verification: unit)
- AC2 — Every `Popover` + `MenuList` popup menu listed in the issue opts into menu mode, and its trigger advertises `aria-haspopup="menu"` with any `aria-controls` resolving to the element that has `role="menu"`, not to a dialog wrapper (capture menu, conversation filter, add-source, server filter, add-endpoint, CherryIn settings; the code toolbar, open-target and Notes sidebar sort menus already use `DropdownMenu` and need no migration) (verification: unit, renderer)
- AC3 — The two remaining plain-button popup menus (profile avatar actions, YAML front-matter) and `ActionMenu` use the fixed primitives, and the avatar trigger advertises and controls the menu while the emoji picker keeps its own dialog semantics; `YamlFrontMatterNodeView` shares `buildPropertyMenuItems` with the context menu (verification: unit, renderer)
- AC4 — The account menu root and rows are a `DropdownMenu`, and `AppearanceMenu`/`HelpMenu` are its `DropdownMenuSub`s; `HeaderNavbar` nested items use `DropdownMenuSub`; single-choice menus announce and behave as radio items (verification: unit, renderer)
- AC5 — `DataSourcePanelHeader` keyboard behavior matches its announced roles (verification: unit, renderer)
- AC6 — `Selector` and `SelectDropdown` implement the listbox pattern (roles, aria-selected/activedescendant, arrows, Home/End, typeahead); their call sites, including `EnvironmentDependencies.tsx`'s `UrlPresetField` on `SelectDropdown`, need no changes (verification: unit)
- AC7 — `LanguagePicker`, `VertexAiSettings`, `TerminalConfigPanel` history and the `EmojiPicker` grid support arrow navigation with correct roles (verification: unit, renderer)
- AC8 — The `CompactMenu` story demonstrates menu mode with its roles and keyboard support, and applies AC2's trigger and control-target checks: the trigger advertises `aria-haspopup="menu"` and its `aria-controls` resolves to the element that has `role="menu"`, not to a dialog wrapper (verification: unit)

## Risks

- Focus regressions: Popover's open/close auto-focus interacts with roving tabindex. Menu mode must not fight Radix's focus return; AC2's renderer checks cover open, navigate, select, Escape.
- Typeahead vs search inputs: filter menus that embed a search field (for example the server filter) must not have printable-key typeahead steal input. Menu-mode typeahead skips when focus is in an editable element.
- Scope creep across 25 files: the primitive-first order keeps most of the fix in two components; the per-site migrations (steps 3-5) are independent and can land as stacked follow-ups if review prefers smaller diffs.
