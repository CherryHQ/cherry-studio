# Agent Note: Extensions Center layout, navigation, and list polish

Status: proposed

English | [中文](2026-12-17-extensions-center-polish.zh.md)

## Problem

The [unified Extensions Center](2026-12-13-extensions-center.md) put Discover, My Extensions, and Sources & Sync behind one sidebar, but the pages inside it still read as separate products:

1. **Two navigation systems for one choice.** Discover switches between Skills, Agents, and MCP with in-page pills, while every other page is chosen from the left sub-navigation. Discover has no page title, uses a wider container than My Extensions, and its skill catalog stacks four navigation rows (type, source, category, section heading).
2. **Inconsistent list anatomy.** Plugins, Skills, MCP, Sources, and Scan use full-width single-column rows with dividers. Icon sizes (20 px plugins, 32 px skills), row padding, corner radii, header-to-list spacing (8–26 px), and search affordances (a full search field on Discover, a collapsed icon elsewhere) differ between pages. MCP type badges and versions sit in separate columns; the Plugins list repeats the word "Configure" on every row; Skills show "Try now" as text next to a switch.
3. **Signals that read as something else.** Recent installs use a green dot that reads as an unread badge, the MCP navigation logo is brighter than the other icons because it is not a lucide icon, the Skills navigation icon (sparkles) differs from the `ToolCase` icon the resource catalog already uses for skills, and the installed check turns red on hover.
4. **Information gaps.** Agent counts show `—` until the catalog loads, 39 agent categories and long-tail skill categories crowd the filter row, the skill detail dialog repeats and contradicts category data, Discover agents cannot be created or imported from the page, and user-created agents are managed only from the agent workspace.
5. **Sources and Scan.** Built-in and custom sources are stacked groups with a large illustration when no custom source exists; Scan opens on an "All" tab that only stacks the same sections and collapses each section to two rows.

A static prototype comparing the current and proposed pages, with every change behind its own toggle, was reviewed with the requester on 2026-12-17.

## Proposal

Refine the Extensions Center UI in place. No data model, IPC, or preference change is required; all changes are renderer-only and reuse `@cherrystudio/ui` components and existing tokens.

### Navigation and page frame

- Move the Discover types into the left sub-navigation: the `Discover` group lists `Skills`, `Agents`, and `MCP` rows with counts, and Discover pages no longer render in-page type pills.
- Add `Agents` to `My Extensions`, rendering the existing settings-variant agent catalog at an Extensions route; the agent workspace's "Manage agents" action navigates there instead of toggling an in-page view.
- Give every Extensions page the same frame: page title row, `max-w-5xl` centered container, 12 px from header to the first tab row or list, 12 px from tabs to list, and 8 px between rows.
- Align the sidebar title with group labels and icons; use `ToolCase` for Skills and `--muted-foreground` for the MCP logo; replace the recent-install dot with the source repository avatar (falling back to the type icon).

### Lists

- Render Plugins, Skills, Agents, MCP, built-in Sources, and Scan candidates as borderless two-column rows: 14 px radius, 10 px × 12 px padding, rows bleed 12 px so content aligns with the title, hover uses `--accent`, no dividers.
- Use 32 px leading icons in every list; skill rows show the source repository avatar (Cherry logo for built-in skills).
- MCP rows show the type as a tag after the name and the version under it.
- Icon-only trailing actions share a 28 px round button with a subtle fill (`Try now` and agent `Start chat` as a chat icon, Plugins `Configure` as a chevron); `More` appears on row hover with the same round hover.
- Replace the collapsed search icon on My Extensions pages with the same search field Discover uses, filtering rows in place.
- Icon-only buttons show their label as a tooltip.

### Discover

- Skills: the source picker becomes a dropdown at the start of the category row; categories are ordered by count, long-tail categories fold into `Other`, and section headings show counts; skills without an icon use a monogram tile.
- Skill detail: recommendation, stars, and source become separate fields and duplicate category data is removed.
- Agents: 39 categories map onto 14; the page gets the `Add` menu (create agent, import DeepSeek history); the count is always shown; the copy-description button is removed.
- Cards are borderless with round action buttons; hovering an installed check shows a neutral `×` instead of red.
- Optional visual set requested for this change: underline source tabs, outline `Add` button, an author and download line on featured cards, and text `Install` / `Configure` buttons on cards.

### Sources and Scan

- Sources: `Built-in` and `Custom` become pill tabs with counts; an empty custom list uses the shared `EmptyState`.
- Scan: drop the `All` tab, order tabs `Skills`, `MCP`, `Plugins`, default to `Skills`, and list every candidate in the selected tab.
- Tabs on Skills, Sources, and Scan use the Discover category pill style.

## Alternatives considered

- **Keep in-page type pills on Discover and only restyle them.** Rejected: users would still choose between two navigation systems for one decision, and the prototype showed the sidebar rows read faster with counts.
- **Collapse the Discover search field into an icon to match My Extensions.** Rejected by the requester in review: the full field is easier to find, so My Extensions adopts it instead.
- **Keep Agents only in the agent workspace.** Rejected: user-created agents are installed resources like skills and MCP servers, and "Manage agents" already opens the same catalog.
- **Ship the optional visual set behind a preference.** Rejected: no per-user toggle is needed for styling; the requester chose to adopt it.

## Acceptance criteria

- AC1 — The Extensions sidebar lists `Discover → Skills / Agents / MCP` and `My Extensions → Plugins / Skills / Agents / MCP` with counts; Discover pages show a page title without in-page type pills; the sidebar title, group labels, and icons share one left edge; Skills uses `ToolCase`, the MCP logo uses `--muted-foreground`, and recent installs show repository avatars or type icons instead of a dot (verification: renderer, Electron)
- AC2 — `My Extensions → Agents` renders the user's agents through the existing agent catalog in two borderless columns with a chat action and hover-only `More`, and the agent workspace's "Manage agents" navigates to it (verification: renderer, Electron)
- AC3 — Every Extensions page uses the same centered frame and spacing (title row, 12 px to tabs or list, 12 px tabs to list, 8 px between rows), and Plugins, Skills, MCP, Sources, and Scan lists render as borderless two-column rows with 32 px icons, 14 px radius, and aligned content (verification: renderer, Electron)
- AC4 — My Extensions rows use round icon-only actions with tooltips (chat for `Try now`, chevron for `Configure`), hover-only `More`, MCP type tags after the name with the version below, repository avatars on skill rows, and a search field that filters the current list (verification: renderer, Electron)
- AC5 — Discover skills put the source dropdown at the start of the category row, order categories by count with long-tail categories under `Other`, show counts in section headings, use monogram tiles for icon-less skills, and the skill detail dialog shows recommendation, stars, and source as separate fields without duplicate categories (verification: unit, renderer)
- AC6 — Discover agents map 39 categories onto 14, show the count before the catalog loads, offer the `Add` menu, and omit copy-description; Discover cards are borderless with round actions and a neutral hover on the installed check (verification: unit, renderer)
- AC7 — The optional visual set renders: underline source tabs, outline `Add`, author and download line on featured cards, and text `Install` / `Configure` card buttons (verification: renderer, Electron)
- AC8 — Sources shows `Built-in` / `Custom` pill tabs with counts and the shared `EmptyState` for an empty custom list; Scan shows `Skills`, `MCP`, `Plugins` tabs without `All`, defaults to `Skills`, and lists every candidate in the selected tab (verification: renderer, Electron)
- AC9 — New strings are synced and translated in all locales (`pnpm i18n:check`), affected renderer tests pass, and `pnpm typecheck:web` and `pnpm lint` pass (verification: unit, renderer)
- AC10 — Light and dark Electron screenshots of every Extensions page match the reviewed prototype, and the final layer moves this note to `implemented/` passing `pnpm agent-notes:check-transition` and `pnpm docs:check` (verification: Electron, docs gate)

## Risks

- The [Extensions Center Spec](2026-12-13-extensions-center.md) is still proposed and owned by another contributor; this note partially supersedes its Discover tabs, Agents placement, and list styling. Both notes stay current and cross-linked, and overlapping in-flight fixes may need rebasing.
- Category folding and the 39→14 agent mapping are presentation rules over remote catalogs; new upstream categories fall into `Other` until the mapping is updated.
- Two-column lists halve row width; long names and descriptions truncate earlier, so rows keep full text in tooltips or detail views.
- Moving "Manage agents" to an Extensions route changes where existing users find agent management.
