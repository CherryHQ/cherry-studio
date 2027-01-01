# Agent Note: Markdown file preview outline

Status: implemented

English | [中文](2026-11-12-markdown-file-outline.zh.md)

## Problem

Issue #22705 requests heading navigation for Markdown documents opened from an agent workspace. The existing PR has no implementation. Current main already owns Markdown file rendering in `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx`, so the outline belongs to that preview rather than a new parallel document renderer or conversation outline.

## Decision

- Add a collapsible outline to rendered Markdown file preview, including files opened by an agent from a workspace. Reuse the same preview for manual file opening; do not add an agent-only parser.
- List rendered H1-H3 headings in document order with indentation. Derive IDs and labels from the actual Markdown rendering pipeline; duplicate headings get stable distinct targets and fenced code is not a heading source.
- Clicking or keyboard-activating an entry scrolls the owning preview viewport to its heading. Scrolling updates the current entry. Keep focus behavior explicit and preserve the user's reading position when merely opening or closing the outline.
- Default to collapsed on narrow panes; offer an accessible outline toggle and localized empty state. Do not consume the editable source pane or alter file content. Source/edit mode keeps its existing controls.
- Rebuild entries on file/content changes, disconnect observers on switch/unmount, and scope anchors to each preview instance so two previews of the same file do not target each other.

## Alternatives considered

- Floating jump menu: uses less space but hides document structure; keep as a future alternative if pane-width acceptance fails.
- Reuse the PDF outline component unchanged: its PDF page-navigation contract does not supply Markdown anchors; share presentation only if its ownership remains clear.
- Add a separate Markdown plugin in the shared preview package: duplicates the renderer's existing Markdown preview and file-navigation lifecycle.

## Verification

- AC1 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx` and `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` derive H1–H3 entries from the rendered Markdown output and exclude code fences and non-heading syntax.
- AC2 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx` and `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` scope heading anchors per preview instance and handle duplicate, Unicode, and formatted headings.
- AC3 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx`, `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreviewToolbar.tsx`, and `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` verify viewport scrolling, active-heading tracking without focus stealing, and scroll-position preservation across outline toggle.
- AC4 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx` and `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` rebuild entries on content changes, disconnect observers on switch/unmount, and leave source/edit mode unchanged.
- AC5 — `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreview.tsx`, `src/renderer/components/FilePreview/plugins/markdown/MarkdownFilePreviewToolbar.tsx`, and `src/renderer/components/FilePreview/plugins/markdown/__tests__/MarkdownFilePreview.test.tsx` implement narrow-pane default collapse, accessible outline controls, and heading-bounded observation.

## Consequences

- Independently parsing heading text can disagree with renderer IDs. The renderer's actual heading output must be the navigation source.
- Observers or global IDs can cross preview instances; explicit viewport ownership and cleanup are required.
- Panel placement and this shared-preview scope are proposed decisions. No implementation or approval is claimed; wait for explicit human approval of this Spec head before implementation.
