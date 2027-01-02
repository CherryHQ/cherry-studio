# Agent Note: Enforce Pandoc delimiter boundaries for single-dollar inline math

Status: implemented

English | [中文](2027-01-02-currency-adjacent-single-dollar-math.zh.md)

## Problem

With `chat.message.math.single_dollar` enabled (the default `true`), `remark-math@6.0.0` / `micromark-extension-math@3.1.0` accepts any single `$` as an opening or closing inline-math delimiter regardless of surrounding whitespace or digits. In prose mixing currency and math such as `It costs US$ 50 for each $n$ item.`, the currency `$` pairs with the opening `$` of `$n$`, emitting text `It costs US`, inline math `50 for each`, and trailing text `n$ item.`. Common currency ranges (`$5 to $10`, `$5-$10`, `US$5 to US$10`, `$5 ($10)`) are similarly misparsed on `origin/main`.

## Decision

Add a self-contained `remarkSafeMath` wrapper plugin in `packages/ui/src/components/composites/markdown/plugins/remark-safe-math.ts` and use it in `withMath()` inside `presets.ts` instead of calling `remarkMath` directly. When `singleDollarTextMath` is enabled, it replaces the newly registered `micromarkExtensions.at(-1).text[36]` construct with a tokenizer that preserves `name`, `resolve`, `previous`, and all `$$` behavior while enforcing Pandoc-style single-dollar boundaries:

- A single opening `$` cannot precede whitespace, a line ending, or EOF.
- A single closing `$` cannot follow whitespace, be empty/whitespace-only, or precede an ASCII digit.
- A single-dollar candidate aborts (`nok`) upon encountering `$$` so backtracking leaves the currency `$` literal and later `$n$` or `$$...$$` delimiters still parse.

The `chat.message.math.single_dollar` preference, its default `true`, stored messages, model inputs, `remarkLatexMath`, and `RichEditor` remain unchanged. This change intentionally adopts the pure Pandoc rules without adding an extra pre-opening ASCII-letter ban and limits the change to `packages/ui`'s `withMath()` path.

## Alternatives considered

- Patching `micromark-extension-math@3.1.0` via pnpm patches: rejected because upstream dist patches are high-risk to maintain, conflict with open PR #27356, and are not self-contained in `@cherrystudio/ui`'s ESM build where `remark-math` stays external.
- Upgrading `remark-math`: not viable because `6.0.0` / `micromark-extension-math@3.1.0` is already the latest major line and upstream does not implement currency delimiter heuristics.
- Adding a pre-opening `[A-Za-z]` prohibition: deferred to keep pure Pandoc boundaries and preserve shapes like `a$b$c`; CJK adjacency such as `计算$n$的值` already works under both rules.
- Updating `readableText.ts` and `ExportService.ts` in the same change: deferred to keep this fix minimal and isolated to `packages/ui` rendering.

## Consequences

- `It costs US$ 50 for each $n$ item.`, `$50 for each $n$`, `Pay $5 $x$`, and similar mixed currency/math text keep the currency literal and render `$n$` / `$x$` as KaTeX inline math.
- Currency ranges (`$5 to $10`, `$5-$10`, `US$5 to US$10`, `$5 ($10)`, `$5\n$10`) stay literal plain text.
- Single-dollar expressions with interior whitespace such as `$ x + y $` no longer render as inline math (`$$ x + y $$` is unaffected). This is the deliberate Pandoc tradeoff a future maintainer should not revert without addressing currency pairing.
- Tightly attached mixed shapes with no whitespace and a non-digit after the second `$` (for example `Pay $5 ($x$)`) remain a known limitation of pure Pandoc boundaries.
- Non-`withMath()` consumers (`readableText.ts`, `ExportService.ts`) still call `remark-math` directly.

## Verification

- Regression — `node node_modules/vitest/vitest.mjs run --project ui packages/ui/src/components/composites/markdown/__tests__/plugins/remark-safe-math.test.ts packages/ui/src/components/composites/markdown/__tests__/markdown.test.tsx packages/ui/src/components/composites/markdown/__tests__/streaming-markdown.test.tsx packages/ui/src/components/composites/markdown/__tests__/streaming-math.test.tsx packages/ui/src/components/composites/markdown/__tests__/markdown-copy-tex.test.tsx` verifies AST boundaries, currency ranges, escapes, code spans, valid inline math, `$$` math, and `singleDollarTextMath: false`.
- Regression — `node node_modules/vitest/vitest.mjs run --project renderer src/renderer/components/markdown/__tests__/remarkLatexMath.test.ts src/renderer/components/markdown/__tests__/AppMarkdown.test.tsx src/renderer/components/chat/messages/markdown/__tests__/ChatMarkdown.test.tsx src/renderer/components/__tests__/SelectionContextMenu.math.test.tsx` verifies static and streaming KaTeX DOM rendering through `AppMarkdown` and `ChatMarkdownRuntime`.
