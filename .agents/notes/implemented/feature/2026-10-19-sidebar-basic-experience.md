# Agent Note: Sidebar basic experience

Status: implemented

English | [中文](2026-10-19-sidebar-basic-experience.zh.md)

## Problem

The main Sidebar changes layout through edge dragging, leaves an empty shortcut list without guidance, and uses different controls and hard-coded selection colors across layouts.

## Decision

- Keep edge dragging for expanded, icon-only, and hidden layouts, with hover recovery when hidden. Keep the existing `ui.sidebar.width` persistence. Do not add a title-bar Sidebar toggle or layout menu.
- Keep application discovery in the existing title-bar Launchpad entry. Show an empty-list hint in expanded and floating layouts explaining how to pin apps through their context menus.
- Use shared buttons, circular icon targets, and pill-shaped expanded rows. Inactive icons stay muted on hover; hover uses a faint neutral fill. Selection follows the title-bar tab background, with neutral filled icons and no selection border or shadows. Translation and code glyphs use solid letter/chevron shapes; avatars and brand logos retain their artwork. Use 200ms color transitions and respect reduced motion. Keep visible inset keyboard focus, accessible names, and full-name tooltips. Preserve shortcut ordering, resource identities, navigation, middle-click, context menus, and unavailable-resource behavior.
- Keep the default layout and favorites. Do not introduce sections, recent items, folders, virtualization, or a new persistence format. Measure performance before proposing further optimization.

## Alternatives considered

- Separate app entries and resources into sections: deferred because it changes ordering and information architecture.
- Add a title-bar Sidebar toggle or layout menu: rejected to keep the title bar uncluttered; edge dragging and hover recovery remain available.
- Add another Sidebar launcher or shortcut picker: rejected because the title-bar Launchpad already owns application discovery and pinning.

## Verification

- AC1 — `src/renderer/components/Sidebar/Sidebar.tsx` and `src/renderer/components/Sidebar/useSidebarResize.ts` preserve edge-drag resizing, hover recovery, and `ui.sidebar.width` persistence without adding a title-bar toggle; covered by `src/renderer/components/Sidebar/__tests__/Sidebar.test.tsx` and `src/renderer/components/Sidebar/__tests__/Sidebar.windowControls.test.tsx`.
- AC2 — `src/renderer/components/Sidebar/SidebarList.tsx` renders the empty-list Launchpad pinning hint without duplicating launchers; covered by `src/renderer/components/Sidebar/__tests__/Sidebar.discovery.test.tsx` and `src/renderer/components/Sidebar/__tests__/SidebarList.test.tsx`.
- AC3 — `src/renderer/components/Sidebar/SidebarList.tsx`, `src/renderer/components/Sidebar/primitives.tsx`, and `src/renderer/components/app/sidebarIcons.tsx` apply neutral filled selected icons, muted inactive hover states, accessible names, and keyboard focus; covered by `src/renderer/components/Sidebar/__tests__/Sidebar.test.tsx` and `src/renderer/components/Sidebar/__tests__/primitives.test.tsx`.
- AC4 — `src/renderer/components/Sidebar/SidebarSortableList.tsx` and `src/renderer/components/Sidebar/SidebarList.tsx` preserve drag-reorder without navigation, middle-click new tab, and unavailable-shortcut removal; covered by `src/renderer/components/Sidebar/__tests__/SidebarList.test.tsx`.
- AC5 — Theme styling, short-window layout, hover recovery, and floating overlay wiring shipped in `src/renderer/components/Sidebar/Sidebar.tsx` and `src/renderer/components/Sidebar/SidebarFooter.tsx` (PR #22537); covered in jsdom by `src/renderer/components/Sidebar/__tests__/Sidebar.test.tsx`.

## Consequences

- Shared button defaults and tooltip wrappers can alter row geometry or drag behavior; verify real controls and Electron geometry.
