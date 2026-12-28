# Agent Note: Limit Button sizing to direct SVG children

Status: implemented

English | [中文](2026-12-21-button-svg-sizing.zh.md)

## Problem

Button applied icon dimensions to every descendant SVG. Its CSS overrode the width and height of wrapped Lucide icons and progress rings. Moving the About ring outside the button fixed that screen but left the same collision in other controls.

## Decision

Apply the default and navbar icon sizes to direct SVG children. With `asChild`, the slotted element is the root. Match that selector in panel and resource list overrides so their 14px and 16px icons keep their dimensions.

## Alternatives considered

Banning CircularProgress inside buttons would miss file icons, avatars and other graphics. Removing all defaults would enlarge existing direct Lucide icons.

## Consequences

Wrappers own nested icon dimensions. Lint flags unsized Lucide icons behind visible JSX wrappers. Dynamic slots and components that render SVG internally still need browser checks.

## Verification

- Regression — `Button / Icon Sizing` in Storybook checks direct, slotted and navbar icons, wrapped 12px icons and a 32px progress ring in Chromium.
- Regression — `scripts/lint/__tests__/ui-composition.test.ts` distinguishes unsized wrapped icons from explicit sizes and direct slotted children.
