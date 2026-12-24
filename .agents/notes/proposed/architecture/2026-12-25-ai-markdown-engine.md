# Agent Note: Incremental Markdown parsing with @ai-markdown/engine

Status: proposed

English | [中文](2026-12-25-ai-markdown-engine.zh.md)

## Problem

Streaming replies currently pass through `AppMarkdown` to `@cherrystudio/ui` `StreamingMarkdown`, then through Streamdown 2.8.3's `remend` repair, `parseMarkdownIntoBlocks` with `marked`, unified remark/rehype, and React components. Several local mechanisms try to make this incremental: Streamdown's block cache, the bracket-math splitter in `parseLatexMarkdownBlocks.ts`, table batches in `StreamingBlock`, and `plainSuffix` for paragraph tails.

Those mechanisms do not share one parser state. Streamdown reuses only completed blocks keyed by the repaired source. The active last block is parsed again, and a single growing paragraph has no completed block before it ends. Incomplete syntax repair can change the previous repaired suffix, so the cached prefix check fails; block splitting also excludes the last three blocks from reuse. `parseLatexMarkdownBlocks` replaces the default splitter only for `\[`, and a custom splitter disables Streamdown's incremental `remend` path. `StreamingBlock.plainSuffix` peels only a trailing fragment after the last sentence boundary; the prefix still changes at each boundary and is parsed again, and newlines, punctuation or `<` make the optimization fall back to full parsing. `StreamingBlock` is also bypassed when callers supply paragraph or table components. The result is several partial caches with different invalidation rules rather than one append-only document state.

Production-preview experiments with a fixed mock stream isolated the cost. The current Streamdown path peaked around 122 MB of V8 used heap during a 40 KB single-paragraph reply, while a bare `<p>` with the same text peaked around 65 MB. Both paths still showed an `embedderHeapUsedSize` peak that returned to about 11 MB after GC; replacing Streamdown with a bare `<p>` did not remove that peak. A reading-mode run and a 40-chunk versus 160-chunk run also grew at comparable rates, ruling out scroll-follow and network chunk count as the primary cause. These measurements were temporary diagnostics, not a committed benchmark.

| Observation | Result |
| --- | --- |
| Streamdown, 40 KB single paragraph, 160 × 40 ms | V8 used heap peak ~122 MB; embedder peak 193 MB; after GC 11.4 MB |
| Bare `<p>`, same input | V8 used heap peak ~65 MB; embedder peak 120 MB; after GC 11.2 MB |
| 40 × 160 ms chunks | Comparable per-second growth; chunk count is not the driver |
| Reading mode with scroll position retained | Still grew and returned to ~11 MB after GC; scroll-follow is not the driver |

The parser swap should therefore be scoped to JavaScript parsing, tree reuse and stable Markdown blocks. It is not a fix for Blink layout allocation measured by `embedderHeapUsedSize`.

## Proposal

### 1. Adopt the engine for parsing only

Add `@ai-markdown/engine` (pin the current `3.13.x` line; MIT; framework-independent) to `packages/ui`, which owns the Markdown composite and already depends on Streamdown and unified. Use the engine's parser, incremental state and mdast/hast output only. Do not import `@ai-markdown/react`, its DOM renderer or its component lifecycle. Cherry keeps ownership of `AppMarkdown`, `ChatMarkdown`, `MarkdownRenderers`, `MarkdownTable`, `CodeBlock`, `Link`, `CitationSup`, file-path rendering and all existing interactive React components.

The adapter belongs next to the existing markdown composite in `packages/ui/src/components/composites/markdown`. The renderer continues to supply app-specific plugin lists, component maps, URL policy and host actions. The adapter converts the engine's stable mdast/hast blocks to the existing React rendering path and preserves the full block source needed by `MarkdownBlockContext`, copy and export actions.

### 2. Make one per-message session authoritative

The adapter owns one incremental session per document/message identity. It receives the full accumulated source on each update, but treats the session as append-only: when the new source starts with the previous source it advances the tail; when a provider correction, edit or replacement diverges it resets from the changed source. The stream status is presentation state only; it must not change the parser rule.

Completed blocks retain identity and source ranges across appends. Their keys come from stable block position/identity rather than an index that changes when earlier blocks split. The engine's `remend` repair applies only to the unfinished tail. Do not use a repaired full-source string as a cache key, and do not keep module-global parser caches shared by messages.

On completion, the adapter finalizes the last block through the normal full-parse path and verifies the streaming result against a static render in tests. The existing streaming pacing and completion behavior owned by [the streamed-text contract](../../implemented/feature/2026-12-14-streamed-text.md) stays unchanged.

### 3. Preserve plugin, component and security parity

The adapter must pass the existing remark and rehype behavior through engine plugin slots rather than silently enabling the engine's own defaults. The parity inventory includes `remarkLiteralAutolinkFix`, `remarkLatexMath`, GFM/definition-list/alert/mark behavior, `remarkHtmlArtifact`, `rehypeBareFilePaths`, the sanitize schema and `rehypeHardenMarkdown`, heading IDs, footnotes, SVG prefixing, code highlighting, URL transforms, file-link preservation and external protocol restrictions. If an engine hook cannot express a Cherry plugin, the adapter keeps a tested compatibility shim instead of widening the allow-list.

All custom components must be mapped from the engine's tree without losing event handlers, contexts or selection behavior. This includes citations, clickable file paths, code-block controls, table copy/export, images, math modes and HTML artifacts. Untrusted HTML, script/style handling and URL checks must pass the same hostile-input tests as the current pipeline. Enabling only the engine defaults without this inventory is not acceptable.

### 4. Treat the single-paragraph boundary separately

The engine's verified prefix-freeze boundary requires a confirmed blank line outside open structures. A single long paragraph with no safe boundary falls back to a full parse. The adapter may keep a restricted fast path for append-only plain text in one existing paragraph: only letters, numbers, spaces and ordinary sentence punctuation are appended to the already parsed paragraph, while unchanged inline nodes keep identity. Markdown syntax characters, structural changes, corrections and completion go through the engine. This is not a full-source punctuation regex and must preserve the same DOM shape and Markdown semantics. The general engine fallback remains available and is measured explicitly.

### 5. Deliver in a Spec stack and remove the old layers only after parity

The first implementation layer wires the adapter and dual-path parity tests behind a feature boundary. The next layer migrates streaming Markdown consumers (Chat, Agent, reasoning, translation, plans and tool output) and records production-preview measurements. Only after parity and the benchmark are accepted does a cleanup layer remove `patches/streamdown@2.8.3.patch`, `parseLatexMarkdownBlocks.ts`, the `StreamingBlock` table/plain-suffix heuristics, the tail context in `useMarkdownStreaming.ts` and unused Streamdown packages. The existing [streaming-markdown-blocks note](../../implemented/bug-fix/2026-12-20-streaming-markdown-blocks.md) and [streamed-text note](../../implemented/feature/2026-12-14-streamed-text.md) remain active and cross-linked until the replacement is verified.

### 6. Account for dependencies, bundle and measurement

`@ai-markdown/engine` currently ships a large dependency tree (including `micromark`, `parse5`, unified, remark plugins, a `remend` version and a KaTeX peer). Pin the engine version, dedupe where possible, avoid loading unused presets, and measure the packaged renderer bundle and startup cost. The performance report must keep JavaScript heap, CPU, DOM node counts and `embedderHeapUsedSize` separate; it must not describe a Blink layout peak as fixed by a parser replacement.

## Alternatives considered

- Extend the Streamdown patch and `StreamingBlock` heuristics: rejected because every layer keeps a different cache key and invalidation rule, and it remains tied to Streamdown's repaired-source and last-block behavior.
- Build a Cherry-owned incremental CommonMark/GFM parser: rejected for this change because delimiter, reference, fence, table, HTML and math correctness is a separate parser project; it is not Cherry's domain.
- Adopt `@ai-markdown/react`: rejected because its component and DOM ownership conflicts with Cherry's React component tree, contexts and interactive controls.
- Adopt `@pierre/words`: rejected because it emits HTML/ANSI without an mdast/unified plugin surface; adopting it would require rewriting custom components, security policy, math and table interactions rather than replacing the parser.
- Adopt `safe-mdx`: rejected because it is MDX-oriented, returns an error on incomplete input and does not cover the current GFM/math/plugin pipeline.
- Adopt `@quirekit/incremark` or `@lezer/markdown`: rejected for the initial step because QuireKit is alpha and exposes a CST rather than mdast, while Lezer requires a new renderer and plugin mapping. Revisit if the engine cannot meet the single-paragraph or plugin requirements.
- Upstream the incremental state into Streamdown: still an option, but it would keep the React-coupled streamdown component boundary and delay the work until upstream accepts the API.

## Acceptance criteria

- AC1 — A streaming message owns one incremental parse session; appending text to the tail does not re-parse or remount completed top-level blocks, and a non-append correction resets from the change without stale output. (verification: renderer; owner: Markdown adapter)
- AC2 — Final Markdown output is equivalent to a full static parse at every tested chunk boundary for paragraphs, emphasis, links, code spans, fenced code, lists, blockquotes, GFM tables, footnotes and definitions, raw HTML, math and file-path transforms. (verification: renderer; owner: Markdown adapter)
- AC3 — Existing interactive components retain behavior: citations, file links and path opening, code-block controls and highlighting, table copy and export, math modes and HTML artifacts. (verification: Electron; owner: markdown surfaces)
- AC4 — Security behavior is preserved: sanitize schema, harden rules, raw HTML handling and external URL protocols reject the same hostile inputs and allow the same trusted links. (verification: unit and renderer; owner: markdown security)
- AC5 — The streaming path no longer calls Streamdown's block splitter or `remend` repair cache; `parseLatexMarkdownBlocks` and `StreamingBlock` table/plain-suffix heuristics are removed or reduced to verified engine-backed fallbacks. (verification: renderer; owner: Markdown adapter)
- AC6 — Production-preview benchmarks record baseline versus candidate for multi-block, table, code-fence and single-paragraph streams, including JS heap, CPU, DOM nodes and `embedderHeapUsedSize`; JavaScript work does not regress and any embedder change is reported separately. (verification: Electron; owner: performance)
- AC7 — A single paragraph without a freeze-safe blank-line boundary remains correct; an append-only plain-text suffix may reuse unchanged inline nodes and paragraph structure, while syntax changes, corrections and completion reset through the engine rather than a full-source regex heuristic. (verification: renderer and Electron; owner: streaming performance)
- AC8 — All streaming Markdown consumers (Chat, Agent, reasoning, translation, plans and tool output) use the adapter or an explicitly documented unchanged path; existing renderer tests pass and affected consumers have coverage. (verification: renderer; owner: markdown surfaces)
- AC9 — Dependency and bundle impact is measured; the engine is pinned, duplicate parser/plugin dependencies are accounted for, and Streamdown or its patch is removed only after parity. (verification: packaged artifact; owner: build and dependencies)
- AC10 — English and Chinese proposal and implementation records stay paired and describe only verified work. (verification: docs gate; owner: Spec author)

## Risks

- Engine plugin APIs may not cover Cherry's custom remark/rehype transforms or may apply whole-document assumptions that conflict with prefix-freeze; this must be proven with parity tests before migration.
- The engine's single-paragraph fallback means the current long-paragraph CPU cost may remain; the proposal does not promise an embedder-heap reduction.
- The engine ships duplicate parser dependencies and a larger unpacked tree; bundle size, startup and memory need packaged measurements, and version upgrades must stay pinned and reviewed.
- Sanitization, raw-HTML and math semantics differ between implementations; any mismatch can be a security or rendering regression.
- Streaming consumers have different state and lifecycle rules (Chat, Agent, reasoning, translation, plans and tool output); migrating all of them together can introduce remount, selection or copy regressions.
- A feature-gated dual path temporarily doubles Markdown code paths; the cleanup layer must be explicit so old heuristics and patches do not survive as latent fallbacks.
- Engine maintenance and API evolution are outside Cherry's control; the adapter boundary should keep a fallback or rollback path until the implementation has shipped and passed packaged validation.
