# Agent Note: Keep project creation available in an empty sidebar

Status: implemented

English | [中文](2026-12-25-empty-project-section.zh.md)

## Problem

The Work sidebar derived sections entirely from existing task rows and project groups. With no projects, the Project section and its creation action disappeared. A single section also hid its header, so adding an empty project section alone could not restore the entry point in a completely empty sidebar. Issue #29908 records this failure.

## Decision

`ResourceList.Provider` accepts `sectionSeeds` using the existing section type. Seeded sections survive without items or groups, and their headers remain visible even when only one section exists. The provider derives header visibility once for both collapse state and virtual rendering.

The left Work sidebar supplies section seeds only in project grouping. Its existing group structure determines the section order, retaining Pinned, custom groups, Project, then Tasks. The Project seed opens the existing project creation dialog. Other list consumers retain their existing header behavior when they omit section seeds.

## Alternatives considered

- Seed a synthetic project group. A nonexistent project would participate in group actions and require special treatment throughout the list.
- Put another creation button outside the list. This would duplicate the existing section action and leave the shared list unable to represent an empty actionable section.

## Consequences

The project creation entry remains available before the first project or task exists. Section headers and collapse behavior use the same derived visibility. This repair adds no project records and changes no persistence or creation protocol.

## Verification

- Regression — `Sessions.test.tsx` fails on the original implementation when locating the project section with zero projects, both with no tasks and with only system-workspace tasks. Both cases pass after the repair, alongside the existing project case.
- Regression — Four explicit renderer test files pass with 223 tests, covering Sessions, ResourceList, virtual-list scrolling and WorkspaceCreateDialog. Existing section order and drag behavior remain covered.
- Regression — `pnpm typecheck:web` passes. These checks exercise renderer behavior and the existing creation dialog, without an Electron end-to-end run.
