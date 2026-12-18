# Agent Note: Extensions Center layout, navigation, and list polish

Status: implemented

English | [中文](2026-12-17-extensions-center-polish.zh.md)

## Problem

The [unified Extensions Center](../../proposed/feature/2026-12-13-extensions-center.md) put Discover, My Extensions, and Sources & Sync behind one sidebar, but the pages inside it still read as separate products:

1. **Two navigation systems for one choice.** Discover switched between Skills, Agents, and MCP with in-page pills, while every other page was chosen from the left sub-navigation. Discover had no page title, used a wider container than My Extensions, and its skill catalog stacked four navigation rows (type, source, category, section heading).
2. **Inconsistent list anatomy.** Plugins, Skills, MCP, Sources, and Scan used full-width single-column rows with dividers. Icon sizes, row padding, corner radii, header-to-list spacing (8–26 px), and search affordances (a full search field on Discover, a collapsed icon elsewhere) differed between pages. MCP type badges and versions sat in separate columns, the Plugins list repeated "Configure" on every row, and Skills showed "Try now" as text next to a switch.
3. **Signals that read as something else.** Recent installs used a green dot that read as an unread badge, the MCP navigation logo was brighter than the lucide icons, the Skills navigation icon differed from the `ToolCase` icon the resource catalog uses for skills, and the installed check turned red on hover.
4. **Information gaps.** Agent counts showed `—` until the catalog loaded, 39 agent categories and long-tail skill categories crowded the filter row, the skill detail dialog repeated and contradicted category data, Discover agents could not be created or imported from the page, and user-created agents were managed only from the agent workspace.
5. **Sources and Scan.** Built-in and custom sources were stacked groups with a large illustration when no custom source existed; Scan opened on an "All" tab that only stacked the same sections and collapsed each section to two rows.

A static prototype comparing the current and proposed pages, with every change behind its own toggle, was reviewed with the requester on 2026-12-17.

## Decision

The Extensions Center UI is refined in place. No data model, IPC, or preference changed; the work is renderer-only and reuses `@cherrystudio/ui` components and existing tokens.

### Navigation and page frame

- The left sub-navigation lists `Discover → Skills / Agents / MCP` and `My Extensions → Plugins / Skills / Agents / MCP` with counts from `useMarketplaceCounts`; Discover pages render a page title instead of in-page type pills.
- `My Extensions → Agents` renders the settings-variant agent catalog at `/app/marketplace/agents` with a help tip and the same `Add` menu as Discover (create or import an agent), and the agent workspace's "Manage agents" action navigates there.
- Every Extensions page uses the non-scrolling `SettingsContentBody width="wide"` (`max-w-5xl`) with a list-only scroll area, 12 px from the header to the first tab row or list, 12 px from tabs to list, and 8 px between rows.
- Skills uses `ToolCase`, the MCP logo uses `--muted-foreground`, and recent installs show the source repository avatar (`getSkillSourceAvatarUrl`) or the type icon instead of a dot.

### Lists

- `src/renderer/components/extensions/ExtensionsList.tsx` owns the shared row, grid, pill-tab, and round-action classes and `ExtensionsRowAction`. Plugins, Skills, Agents, MCP, built-in Sources, custom Sources, and Scan candidates render as borderless two-column rows (14 px radius, 10 px × 12 px padding, 12 px bleed, `--accent` hover, no dividers) that switch to two columns at a 640 px container width while keeping their virtualized lists.
- Lists and Discover cards share one 40 px leading icon tile with a 14 px radius; skill rows show the source repository avatar (Cherry logo for built-in skills); MCP rows show the Discover icon for built-in servers (else the logo, the repository owner's GitHub avatar, or a monogram), the type tag after the name, and the version below it.
- Icon-only trailing actions use a 28 px round button with a tooltip (`Try now` and agent `Start chat` as a chat icon, Plugins `Configure` as a chevron, custom-source removal as a trash icon); `More` appears on row hover or focus.
- My Extensions pages use the same `ResourceCatalogSearchInput` field as Discover.

### Discover

- Skills: the source picker is a dropdown (`SkillSourceMenu`) at the start of the category row; categories are ranked by size and domains with fewer than five skills fold into `Other`; section headings show counts; icon-less skills use monogram tiles; featured cards show an author and download line.
- Skill detail: recommendation, stars, and source are parsed into separate fields, and the category is a header badge without duplicates.
- Agents: 39 upstream groups map onto 14 categories, the count is shown before the catalog loads, the `Add` menu creates or imports agents, and the card keeps a single add action (copy-description lives only in the detail dialog).
- Card actions are 28 px round icon buttons labelled by tooltip; an installed check turns into a neutral × on hover. MCP source tabs are pills like the category filter, and the `Add` button stays filled.

### Sources and Scan

- Sources: `Built-in registries` and `Custom sources` are pill tabs with counts, opening on built-in registries; an empty custom list uses the shared `EmptyState` with an add action.
- Scan: tabs are `Skills`, `MCP`, `Plugins` with counts and no `All`; the page opens on `Skills` and lists every candidate in the selected tab without collapsing.

## Alternatives considered

- **Keep in-page type pills on Discover and only restyle them.** Rejected: users would still choose between two navigation systems for one decision, and the prototype showed the sidebar rows read faster with counts.
- **Collapse the Discover search field into an icon to match My Extensions.** Rejected by the requester in review: the full field is easier to find, so My Extensions adopts it instead.
- **Keep Agents only in the agent workspace.** Rejected: user-created agents are installed resources like skills and MCP servers, and "Manage agents" already opened the same catalog.
- **Ship the optional visual set behind a preference.** Rejected: no per-user toggle is needed for styling; the requester chose to adopt it.
- **Round icon actions on Discover cards.** Superseded during implementation by the adopted optional visual set, which uses text `Install` / `Configure` buttons on cards.

## Consequences

- The [Extensions Center Spec](../../proposed/feature/2026-12-13-extensions-center.md) is still proposed and owned by another contributor; this note supersedes its Discover tabs, Agents placement, and list styling, and overlapping in-flight work may need rebasing.
- Category folding and the 39→14 agent mapping are presentation rules over remote catalogs; new upstream categories fall into `Other` until the mapping is updated.
- Two-column rows halve row width, so names, descriptions, and Scan paths truncate earlier; full text remains in tooltips, detail views, or the import dialog.
- Agent management moved from an in-page view to an Extensions route.
- `AgentImportPopup` moved to `src/renderer/components/popups/` so Discover and Data settings can share it without a cross-page import.

## Verification

- AC1 — #28629 renderer tests for the Extensions sidebar and `useMarketplaceCounts`, plus light/dark Electron captures of the sidebar rows, counts, page titles, and avatars.
- AC2 — #28629 `AgentPage` test "opens agent management in Extensions from the entity rail when sessions are on the right" and #28641 `ResourceGrid` test "starts a chat from a settings Agent row without opening the editor", plus Electron captures of My Extensions → Agents.
- AC3 — #28638 and #28641 Electron captures of Discover, Plugins, Skills, Agents, and MCP, and this layer's captures of Sources and Scan in the shared frame and two-column rows.
- AC4 — #28641 renderer tests for the Plugins, Skills, and MCP search fields, row actions, and MCP version line, plus Electron hover checks of `More` and tooltips.
- AC5 — #28638 `MarketplacePage`, `RegistrySkillsCatalog`, and `MarketplaceSkillDialog` tests, including category ranking whose fault injection (ignoring the minimum size) surfaces a `Legal` pill.
- AC6 — #28638 `marketplaceTemplateCatalog` and `MarketplaceTemplates` tests, including "keeps the card to a single add action", plus Electron captures of Discover agents.
- AC7 — #28638 light/dark Electron captures of author/download lines, round icon card actions, pill MCP tabs, and the filled `Add` button.
- AC8 — `ExtensionsSourcesPage.test.tsx` "opens on built-in registries and shows counted Built-in / Custom tabs" and `ExtensionsCenter.test.tsx` Scan tests for tab order, `Skills` default, and "lists every candidate in the selected tab without collapsing"; fault injection (defaulting Scan to `Plugins`, slicing plugins to two, defaulting Sources to `Custom`) fails them.
- AC9 — Each layer ran `pnpm i18n:check`, `pnpm typecheck:web`, `oxlint`, and the affected renderer Vitest files.
- AC10 — Light and dark Electron captures are published as verification artifacts on #28638, #28641, and this layer, and this move passes `pnpm agent-notes:check-transition` and `pnpm docs:check`.
