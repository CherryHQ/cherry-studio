# Agent Note: Comment on files from the Agent file pane

Status: implemented

English | [中文](2026-10-30-file-pane-comments.zh.md)

## Problem

The Agent file pane can quote part of a Word, Excel, PDF or PowerPoint file into the composer: the user turns on the picker, clicks a paragraph, cell range, shape or page, and clicks **Quote selection**. The composer gets a `reference` chip whose prompt text is a fenced `selection-ref` block: the file path, a structural anchor computed by the preview plugin (`packages/file-preview/src/documentAnchor.ts`), an excerpt, and a file stamp. The office-transform skill reads the anchor from that block to locate what to change.

Two gaps remain:

- A quote carries no request. The user writes what they want in the composer and has to describe again which quote it applies to. Leaving several targeted remarks across a file, the way a code review does, has no direct path.
- Text files (source code, plain text, Markdown/HTML/SVG source in Edit mode) cannot be quoted at all. The user copies lines and line numbers by hand.

## Decision

Scope: the Agent file pane and the Agent composer, which are the only surfaces wired for selection references today. A comment is a message to the agent. Files are never modified, and a comment lives only in the composer draft until it is sent.

### Comment model

- A comment is a location, an excerpt and the user's text, inserted as one composer `reference` chip. Several comments accumulate as several chips and go out in one message with whatever else the user types.
- `SelectionReference` gains an optional `comment` (trimmed, non-empty).
- The chip's description shows the comment, falling back to the excerpt. A chip with a comment shows a comment icon; a document quote without one shows a quote icon, named in the token's persisted `icon` so a sent message keeps it.

### Text files

- The pane's text editor (`FileEditor`, Pierre `File`, editable or read-only) turns on Pierre's gutter utility. Hovering a line shows a comment button beside its line number; clicking it comments that line.
- Dragging across line numbers selects a range (`enableLineSelection`), and the button comments the whole range (`onGutterUtilityClick(range)`).
- The comment box opens inline under the last line of the range through Pierre line annotations (`lineAnnotations` + `renderAnnotation`): a single padded text field on the editor's own background, sized to the visible editor and kept in view while the code scrolls sideways, with a submit button inside it and no line highlight behind it; its placeholder names the shortcut. The button or Cmd/Ctrl+Enter submits; Escape or clicking elsewhere in the window cancels, while switching to another window keeps the draft. Escape returns focus to the file; submitting moves it to the composer, as every chip insertion does. One draft is open at a time.
- While the box is open, edits above it move it with the text: Pierre's editor remaps line annotations on document changes.
- Submitting inserts a chip labelled `name · L19` or `name · L19–21`. Its prompt text is plain Markdown, not a `selection-ref` block: the absolute path, the line range, the commented lines verbatim in a fenced code block (truncated at `SELECTION_EXCERPT_MAX_LENGTH`), and the comment.
  - The office-transform scripts reject anchor formats other than xlsx, docx, pdf and pptx (`office_extract.py`), and a text file must not be routed to that skill.
  - Line numbers are those at submit time. The verbatim lines let the agent find them again if the file changes before the message is sent.
- Rendered previews (Markdown preview, HTML preview) are out of scope; their source is commentable in Edit mode.

### Documents (docx, xlsx, pdf, pptx)

- The picker and the plugins' anchors stay as they are. No renderer changes: every plugin already maps what the user picks to an anchor in the document's own structure.
- **Quote selection** becomes **Comment**. It opens the same comment field at that position, on its own surface because it floats over the document. Submitting with text attaches the comment. Submitting empty quotes the selection exactly as today.
- The chip keeps its `selection-ref` block, with `comment` added at the top level beside `anchor`. The skill passes only `anchor` to its scripts, so they need no change. `SKILL.md` documents the new field.

### Out of scope

- Showing submitted comments on the rendered document. That needs an inverse mapping from each format's anchor back to rendered DOM, which is the part that would require renderer work.
- Writing comments into files: Word comments, Excel notes, PDF annotations.
- The non-agent chat composer, comment threads, and persistence outside the draft.

## Alternatives considered

- **Rewrite the Office and PDF renderers to own comment anchoring:** not needed. The plugins already produce structural anchors; only the comment input is missing.
- **Write comments into the document as native annotations:** a different feature. It modifies user files and needs per-format writers.
- **Keep submitted comments as markers on the file:** deferred. Markers would diverge from the composer once a chip is edited or removed; the composer stays the single place a comment lives.
- **Send text-file comments as `selection-ref` with a new `text` anchor format:** rejected. The skill's scripts reject unknown formats, and the block would invite the agent to route a code file to the Office skill.
- **A floating comment button beside each picked document part:** rejected for now. It needs geometry from every format; the existing fixed action position works for all of them.
- **Status quo (quote, then describe in the composer):** the request loses its location, and text files have no quote at all.

## Verification

- AC1 — `src/renderer/components/FileEditor.tsx` and `src/renderer/components/FileCommentBox.tsx` enable Pierre gutter comment utility for editable and read-only text files and open the inline box under the clicked line; covered by `src/renderer/components/__tests__/FileCommentBox.test.tsx` and `src/renderer/components/chat/panes/__tests__/ArtifactPane.test.tsx`.
- AC2 — `src/renderer/components/FileEditor.tsx` enables line-range selection (`enableLineSelection` + `onGutterUtilityClick`) opening the comment box under the last selected line; covered by `src/renderer/components/__tests__/FileCommentBox.test.tsx`.
- AC3 — `src/renderer/components/composer/selectionReferenceToken.ts` and `src/renderer/components/composer/tokenView/ComposerToken.tsx` format text-file comments as plain Markdown with absolute path, line range, verbatim fenced code, and comment without `selection-ref`; covered by `src/renderer/components/composer/__tests__/selectionReferenceToken.test.ts`.
- AC4 — `src/renderer/components/FileCommentBox.tsx` blocks empty submissions on text files, supports Cmd/Ctrl+Enter submit, Escape/outside cancel, and preserves draft on window blur; covered by `src/renderer/components/__tests__/FileCommentBox.test.tsx`.
- AC5 — `src/renderer/components/FileEditor.tsx` anchors the inline comment box via Pierre `lineAnnotations` so edits above remap its line position; covered by `src/renderer/components/__tests__/FileCommentBox.test.tsx`.
- AC6 — `src/renderer/components/chat/panes/ArtifactPane.tsx`, `src/renderer/components/FilePreview/FilePreview.tsx`, and `src/renderer/components/composer/selectionReferenceToken.ts` open the comment box for Office/PDF document picks and attach optional `comment` alongside `anchor` in `selection-ref`; covered by `src/renderer/components/chat/panes/__tests__/ArtifactPane.test.tsx` and `src/renderer/components/composer/__tests__/selectionReferenceToken.test.ts`.
- AC7 — `resources/skills/office-transform/SKILL.md` documents the `comment` field alongside unchanged `anchor` handling.
- AC8 — `src/renderer/components/composer/variants/shared/useComposerSelectionReferenceInsertion.ts` and `src/renderer/components/composer/selectionReferenceToken.ts` accumulate multiple file comments as independent composer reference chips in one message; covered by `src/renderer/components/composer/__tests__/selectionReferenceToken.test.ts`.

## Consequences

- Pierre exposes the gutter utility on `File`; whether it runs while the editor is attached is unverified. The first implementation step checks it. If it does not, the fix goes upstream or into the existing `@pierre/diffs` patch, flagged for review before any workaround.
- Line numbers go stale if the file changes between submitting and sending. The verbatim lines mitigate this but do not prevent it.
- Long ranges are truncated at the excerpt limit, so the agent may need to read the file for the rest.
- Each comment adds its excerpt to the prompt; many large comments grow the message.
- Existing anchor limits carry over: a PDF comment points at a whole page, and Word headers, footers, footnotes and table cells have no anchor, so they cannot be commented.
- This adds a selection action that the [Pierre code surfaces Spec](../architecture/2026-10-24-pierre-code-surfaces.md) kept out of its migration scope.
