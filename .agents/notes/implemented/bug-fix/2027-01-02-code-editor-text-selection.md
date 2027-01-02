# Agent Note: Highlight only selected text in CodeMirror editors

Status: implemented

English | [中文](2027-01-02-code-editor-text-selection.zh.md)

## Problem

CodeMirror's built-in `drawSelection` fills every visual line crossed by a multi-line selection to the line edge. `PromptEditorField` also gives its first two rendered lines `padding-right: 4rem` so text clears the corner controls, and `drawSelection` reads the first `.cm-line`'s padding to compute the right edge of all full-line selection rectangles. Selecting all in the prompt editor therefore stopped the highlight 4rem before the right edge while the rightmost selected characters remained selected but unshaded. Other CodeMirror editors shared the full-line block style, while the rest of the app uses text-level selection.

## Decision

Replace the stock `drawSelection` extension in `CodeEditor` with a custom selection layer that highlights only selected characters. The layer clips selections to `visibleRanges`, splits wrapped ranges into visual rows, computes horizontal bounds from the line's `bidiSpans`, and aligns each row's vertical bounds to `lineBlockAt` line boxes. Adjacent spans merge so translucent theme colors do not stack. A custom cursor layer and hidden-native-selection theme keep multi-cursor, rectangular selection, cursor blink, caret visibility and existing `.cm-selectionBackground` / `.cm-cursor` theme styling. `CodeEditor` forces `drawSelection: false` after caller options, and `PromptEditorField` keeps its padding rule for corner clearance.

## Alternatives considered

- Turn off `drawSelection` and rely on browser-native selection: simplest, but loses visible secondary cursors and rectangular selections because native selection only paints the main range.
- Keep the stock layer and move the corner clearance to `.cm-content` padding or move the corner controls outside the text column: fixes the clip without changing the block style, but keeps the non-standard full-line highlight everywhere else.
- Patch `@codemirror/view` or write a custom layer per consumer: patching a dependency affects all CodeMirror usage and upgrades poorly; per-consumer layers duplicate geometry.
- Copy the full `drawSelection` implementation: heavier than needed, and its open-end line expansion is the behavior being removed.

## Consequences

All `CodeEditor` surfaces (prompt editors, code block edit view, MCP/CLI config editors, custom CSS, notes source) now highlight only selected characters in both LTR and RTL text, across wrapped lines, while preserving multi-cursor and rectangular selection. Line breaks and blank lines are not painted; trailing spaces and fold placeholders are. Vertical selection bounds now span full line boxes rather than glyph height, and rely on `lineBlockAt` plus device-pixel snapping. `nativeSelectionHidden` is not exported by CodeMirror, so wrapped-line caret association keeps its default DOM selection adjustment; cursor rendering itself remains custom. `PromptEditorField`'s `.cm-line:nth-child(-n+2)` rule still selects the first rendered viewport lines rather than fixed document lines, which remains a separate corner-clearance issue.

## Verification

- Regression — `packages/ui/src/components/composites/code-editor/__tests__/selection-layer.test.ts` covers visible-range clipping, wrapped-row splitting at soft-wrap boundaries, blank/line-break skipping, trailing spaces, bidi span direction bounds, and span merging.
- Regression — `packages/ui/src/components/composites/code-editor/__tests__/code-editor-selection.test.tsx` verifies a single selection/cursor layer even when `drawSelection: true` is passed and multiple selection ranges remain editable.
- Regression — isolated dev instance verified prompt editor select-all before/after (baseline right edge 1115px vs text-width markers reaching 1175px; RTL coverage 507–751.9px measured from character rects), partial drag selection, Cmd-click secondary cursors, Option-drag rectangular selection, Chinese IME composition, 300-line viewport clipping/scrolling, and custom CSS code editor gutters/folding in dark theme.
- Regression — `pnpm exec tsc --noEmit -p packages/ui/tsconfig.json`, `pnpm exec tsrs --noEmit --fast -p tsconfig.web.json --composite false`, `oxfmt`, `oxlint`, and affected `code-editor`/`PromptEditorField` Vitest files pass.
