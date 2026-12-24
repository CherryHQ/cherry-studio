---
name: cherry-settings-ui
description: Standardize layout, alignment, dividers, spacing, and control sizes on Cherry Studio settings pages and settings lists. Resource detail pages follow their own UI guidelines.
---

# Settings UI Guidelines

Apply these rules to general settings pages and their subpages, and to resource lists within Settings. Individual resource detail pages, such as MCP and Skill detail pages, follow their own layout and interaction guidelines.

1. Reuse `SettingsContentColumn`, `SettingsPageHeader`, and `SettingRow`. Align page titles, descriptions, group headings, category labels, setting rows, and item names to a common left edge. On list pages, place filters, search, and the primary action in a single right-aligned row where possible.
2. Use the `plain` variant of `SettingGroup` for lists without an outer border. Use `SettingDivider` between settings and, for each group, below the heading and after the last item. Keep flat list rows transparent at rest and on hover. When the whole row is clickable, show a pointer cursor on hover. Keyboard focus uses the shared focus halo described in [DESIGN.md](../../../DESIGN.md#focus), so the row adds no outline of its own. Give inline buttons their own interaction feedback.
3. Keep dividers lighter than control borders. Leave more space between groups than between rows in the same group. Follow the [shared settings styles](../../../src/renderer/pages/settings/settingsStyles.ts) for color and spacing.
4. Use the same height for text inputs, dropdowns, and action buttons. Keep switches and help icons at their standard sizes. Give icon buttons in the same group equal hit areas and align their visible icon shapes.
5. Right-align controls within each row. Use the shared width presets for dropdowns and other input controls, with matching widths for content of similar length. Match the width of an engine or provider dropdown that determines subsequent settings to the total control width of input rows in the same group. Use compact controls for short numbers and standalone short options, and allow more room for long text and model names. Size buttons to their labels and let them wrap to the next line in narrow windows.
6. When an input has an action such as **Check**, give the input and button together the same width as the controls in adjacent input rows. Align the left edges of the inputs and place the button directly to the right of its input. In narrow windows, the pair can move to the next line together.
7. Match the dropdown menu width to its trigger. Align both edges of the open menu with the edges of the trigger.
8. Left-align text values and placeholders for inputs such as URLs, tokens, IDs, and paths. Use short hints or examples for placeholders, such as **Choose a folder** for **Backup folder**. Right-align values and placeholders for numeric inputs when users need to compare values or align units. Use the same background for inputs with unit labels as for regular inputs, with the unit on the right.
9. Place a setting by how it relates to the setting it depends on:
   - **Child options** only refine their parent, such as **Show message header** under **Message style**. Put them in one bordered panel directly below the parent row, with no divider between the row and the panel. A preview of the combined result comes first, followed by one `SettingRow` per child with a divider above each. Toggling a child must not move its own control. Do not nest panels. The message style block in [ChatPreferenceSections](../../../src/renderer/components/chat/settings/ChatPreferenceSections.tsx) is the reference.
   - **Dependent settings** stand on their own but need another setting to be on. Keep them aligned with the other rows in their group.

   Controls and actions with the same prerequisite should share the same availability condition. When the prerequisite is missing, keep them in place, dim the labels and controls, disable interaction, and preserve the current values. Re-enable them when the prerequisite is met again.
10. For clearing a shortcut, path, or other saved value, use a separate **Clear** button with the `outline` variant of `Button`. Match the field height and place the button to its right. Keep the button in place, dimmed and disabled, when there is no value to clear so the field width stays stable.
11. Put secondary explanations in a **?** help tooltip next to the page title or setting label using `HelpTooltip`. Show information that affects the user's decision directly beside the setting.
12. When the page title, group heading, or setting label already establishes the scope, use a short action label such as **Back up** or **Restore**. Reuse existing translation keys for settings with the same meaning across pages.
13. For refreshing or rechecking an entire group, use a low-emphasis `ghost` icon button immediately after the group heading and center it vertically with the heading. Provide a `Tooltip` and an accessible name. Place actions for individual items on the right side of their respective rows.
14. Use the same concise feature name and translation key for a navigation item and its page title. Choose an icon that represents the feature. Use a generic document icon for document parsing that supports multiple formats. A feature that handles a single format can use a format-specific icon.
15. Scope style changes to the target settings page and preserve how shared components are used elsewhere.
