# Agent Note: Reuse stable content within growing Markdown blocks

Status: implemented

English | [中文](2026-12-20-streaming-markdown-blocks.zh.md)

## Problem

Appending one row or a few words can repeat parsing, sanitization and element creation for the whole table or paragraph even when the browser retains the old nodes. Incomplete display equations can alternate between KaTeX output and parse errors. Passing a custom splitter for every message also disables Streamdown's incremental repair of incomplete syntax.

## Decision

Use the default splitter unless the source contains a bracket math opener. During generation, render valid formula prefixes through the existing math plugin. Final input goes through normal error handling.

For regular pipe tables, pass bounded batches through the same Markdown pipeline. Repeat the header for parsing and alignment, mount one header and one body, and retain the full block source for copying. A long single-line paragraph can append a restricted plain text suffix in the same paragraph. Derive both optimizations from the current source so a correction can replace earlier content.

## Alternatives considered

- A text preview followed by a replacement Markdown tree would move text, controls and selections.
- Memoizing only the rendered rows would still parse and sanitize every cell on each append.
- Splitting arbitrary Markdown at punctuation could change link, code or emphasis boundaries.

## Consequences

The active table batch repeats some work. Ambiguous tables and complex paragraph tails retain full parsing. The renderer still pays for block splitting and layout. Formulas can pause until the next valid term arrives. Ordinary inline delimiters keep their existing interpretation, including currency.

## Verification

- Regression — `AppMarkdown.test.tsx` checks partial and invalid final formulas, corrected text, Unicode, and link reuse.
- Regression — `MarkdownTable.test.tsx` checks a corrected earlier row, link reuse, alignment, escaped pipes, complete copy and export, and row identity at completion.
- Regression — Electron replay of one DeepSeek Flash answer checks both reveal presets against the same streamed inputs. Separate growing-block fixtures isolate the cost of appending to retained content.
