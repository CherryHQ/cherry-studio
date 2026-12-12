---
description: Per-attachment routing to native file parts or capped extracted text and analysis, with read_file paging for truncated overflow and full audio/video analysis
sources:
  - src/main/ai/messages/attachmentRouting.ts
  - src/main/ai/messages/attachmentBudget.ts
  - src/main/ai/messages/attachmentInlineBudget.ts
  - src/main/ai/messages/attachmentWorkerClient.ts
  - src/main/ai/messages/attachmentTextExtraction.ts
  - src/main/ai/messages/fileProcessor.ts
  - src/main/ai/tools/adapters/aiSdk/builtin/ReadFileTool.ts
  - src/main/features/fileProcessing/media/MediaAnalysisService.ts
  - src/shared/utils/file/fileExtensions.ts
  - src/renderer/utils/file.ts
---

# Chat Attachments

How a user's attached files reach the model on a chat turn.

**One rule, per attachment:** if the provider+model can take it as a native
input, send the **native file**; otherwise send its **extracted text**, inlined
and capped. The `read_file` tool only exists to page the overflow of large
text — it is never the *only* way the model sees content.

This is deliberate: visibility must not depend on the model choosing to call a
tool. A weak (or non-tool-calling) model still sees every attachment, and a
provider that handles a modality natively keeps doing so — no capability
regression.

## Routing matrix

Decided per file part in `prepareChatMessages`
(`src/main/ai/messages/attachmentRouting.ts`):

| Attachment | Native when | What the model receives |
|---|---|---|
| image | model is vision | native image part (inline) |
| image | non-vision, OCR finds text | OCR text, inline (capped) |
| image | non-vision, no OCR text (or OCR unconfigured/failed) | user-facing error; no provider request |
| pdf | provider+model native PDF | native PDF part (inline) |
| pdf | otherwise | extracted text, inline (capped) |
| office (`docx/xlsx/pptx/odf`) | — | extracted text, inline (capped) |
| text / code | — | decoded text, inline (capped) |
| no extension, or an unrecognized extension | — | decoded text when the bytes are text; otherwise unsupported note |
| audio | model and resolved endpoint are audio-capable | native audio part (inline) |
| audio | otherwise | compact timestamped media analysis, inline (capped) |
| video | model and resolved endpoint are video-capable | native video part (inline) |
| video | otherwise | compact timestamped media analysis, inline (capped) |
| unknown extension with binary content (zip/exe/…) | — | short note ("unsupported file type") |

- **Native** → the file part is left in place and materialized as a `data:` URL
  by `materializeNativeFilePart` (`src/main/ai/messages/fileProcessor.ts`), which
  also normalizes the `mediaType` to the on-disk MIME. The provider gets the real
  file as a user-message part. (The function is named for the boundary: provider
  File-API upload for large files would slot in behind the same signature.)
  Locally decoded PNG, JPEG, WebP, and GIF images with a short edge below the
  15 px attachment compatibility target are padded with opaque white before
  the request bytes leave the main process; stored FileEntry and persisted message
  part bytes remain unchanged. Compliant images and inputs outside the strict
  decoder, including remote URLs and AVIF/HEIC, pass through unchanged; images
  that cannot be padded are also sent unchanged. Each decision (valid, rejected or
  padded) is cached by a SHA-256 digest of the data URL in a bounded 512-entry
  LRU, so a history image repeated across model calls is decoded only once. This prevents providers such as
  Volcengine Ark from rejecting the whole request and aborting the turn when an
  image edge is below their minimum.
- Unknown extensions undergo a conservative content sniff (binary detection +
  encoding confidence). Binary bytes or ambiguous legacy encodings get a short
  unsupported note instead of being decoded into mojibake.
- A non-vision image only degrades to OCR text when OCR actually finds text.
  Otherwise (empty OCR result, unconfigured or failed OCR) attachment routing
  raises a localized error before opening the provider request. A gateway-backed
  model that accepts images must have **Vision** enabled under Provider Settings
  → model input modalities; that user override takes precedence over the catalog
  and sends the native image without running OCR.
- Any other per-file failure (missing entry, parse error, failed materialization)
  degrades to a `[could not read this file].` note rather than dropping the
  file or failing the request.
- Media analysis describes video frames with the selected Video Vision model,
  or with the chat model when none is selected and it is a selectable vision
  model; `read_file` passes the same chat model. A saved Vision Model that was
  deleted, whose provider is disabled, or that lost image input counts as none
  selected, and the chat model needs an enabled provider too.
- A failed probe degrades to the unreadable-file note. Failed non-native
  audio/video analysis on the latest user message stops before the provider
  request with a localized error that names the missing setting (a Vision Model
  for a silent video, speech recognition for untranscribed audio); on an earlier
  message it degrades to a model-visible note so history cannot block later
  turns. Cancellation continues to abort the request.
- **Non-native** → the file part is replaced by its extracted text (see the
  cap below). The internal `fileEntryId` is never written into the prompt.

Only `fileEntryId`-backed (first-party chat) images enter the OCR path. Gateway /
external file parts (no `fileEntryId`) are still eagerly materialized, but
image/audio/video parts are omitted when native support is false. Other
gateway/external file types keep their existing behavior.

## Supported extensions (upload allowlist)

What the composer lets the user pick is `imageExts`, `documentExts`, and
`textExts` (`src/shared/utils/file/fileExtensions.ts`) — images and documents
always, plus every linguist-recognized code extension and the `customTextExts`
additions (dotfiles, config, log, and domain formats such as `.conf`,
`.config`, `.yaml`, `.toml`, `.ini`) — and known `audioExts` and `videoExts`.
Chat accepts those known audio and video files on text-only and mixed models.
Routing is native-first when the model and resolved endpoint can take the
modality; otherwise the turn inlines capped text from `MediaAnalysisService`.
`.webm` is classified by the media layer. Chat probes its bytes before choosing
a native audio or video part, and native materialization keeps the authoritative
probed MIME. That union covers C# (`.cs`),
stylesheets (`.css`), shell scripts (`.sh`, `.bash`), and common configuration
files. Unknown extensions are not rejected outright — `isSupportedFile`
(`src/renderer/utils/file.ts`) falls back to a content sniff that accepts text
content. Unknown extensions with binary content are rejected with an aggregate
"N files are not supported" toast in the composer. On the request path, files
with no extension or an unrecognized extension (`FILE_TYPE.OTHER`) reach the
conservative decoder too. Binary bytes or legacy encodings too ambiguous to
decode safely produce a short unsupported-type note (see the routing matrix
above).

## The cap (the only context guard)

Extracted text and compact media analysis are bounded so multi-turn context stays in control:

- text ≤ cap → inlined in full.
- text > cap → inline the first `cap` chars + a trailer:
  - tool-capable model: `[truncated N/total — call read_file("name", offset=N) for more]`
  - otherwise: `[truncated N/total]`

When a context window is known, system text, tools, history, and native media
are priced first. Attachments share the remaining request budget. A worker
prices attachment bodies by UTF-8 byte length as a conservative token bound;
small files fit whole and larger files share the remainder. It selects a
Unicode-safe fitting prefix without whole-body BPE or repeated prefix counting.
This can inline less text than exact token counting, especially for ASCII.

Without a computable request budget, the fallback cap is 8k characters per file.

## `read_file` — paged full attachment detail

`src/main/ai/tools/adapters/aiSdk/builtin/ReadFileTool.ts`, using the
per-request attachment allow-list from the tool-call context.

- Input `{ filename, offset?, limit? }`. The `filename` is the model-facing
  **handle** (unique, normalized — see `collectFileAttachments`), resolved to an
  entry id against a per-request allow-list. The model never sees or guesses
  entry ids, and can only read files attached to the current conversation.
- Returns paginated text: extracted document text, image OCR, or full
  timestamped audio/video analysis. Errors are sanitized to filename-level
  messages; details are logged, not returned. Cancellation propagates.
- Exposed to tool-capable models whenever the request carries first-party file
  attachments (`applies: scope.hasFileAttachments`). It pages over-cap text; when
  everything inlines within the cap the model simply never needs to call it.
- Claude Code exposes the same read operation through the Cherry Assistant-only
  `assistant-files` MCP server. Its model-facing handles are stable, opaque
  hashes of FileEntry ids. The server rebuilds its allow-list from the current
  session transcript when each tool call runs, so deleting a message revokes
  access immediately. Ordinary Claude Code Agents receive neither this server
  nor its attachment manifest.
- Because native media is kept inline (never routed through the tool),
  `read_file` carries no media result — no `toModelOutput` base64 re-read, no
  resend re-materialization.

Cherry Assistant also gets approval-gated `save_attachment` from the same
session-scoped server. It writes only new paths inside the session workspace and
never overwrites an existing file. No attachment state or write tools are added
to the shared chat runtime or to ordinary Agents.

## Extraction & OCR

| Concern | Owner |
|---|---|
| office/pdf/text → text | `extractDocumentText` (`src/main/ai/messages/attachmentTextExtraction.ts`) |
| image → text (non-vision) | `FileProcessingService.ocrImage` (`src/main/features/fileProcessing/`) |
| audio/video chat turn → compact analysis | `MediaAnalysisService` (`src/main/features/fileProcessing/media/`) |
| audio/video read_file → timestamped analysis | `MediaAnalysisService` (`src/main/features/fileProcessing/media/`) |

`ai/` reaches OCR through the `FileProcessingService` rather than deep-importing
the feature, keeping processor/handler internals in that domain. Both
`extractDocumentText` and the OCR path are path-free and cache their result by
content version (30 min), so the eager every-turn pass over history doesn't
re-extract or re-OCR the same file. `extractDocumentText` reads bytes through
`FileManager.read` (PDF via `pdf-parse`, legacy binary Excel via SheetJS,
other Office documents via `officeparser`/`word-extractor`, known text extensions via
`decodeTextWithAutoEncoding`, and files with no extension or an unrecognized
extension (`FILE_TYPE.OTHER`) via `decodeTextBufferIfText`) and dispatches on
the `FileEntry` canonical `ext`. The conservative decoder returns `null` when
the bytes are binary or their legacy encoding is too ambiguous to decode safely.

Plain-text decoding and inline-budget allocation run in short-lived worker
threads, with at most two active workers across requests. FileManager owns file
access and main retains the version cache. Queued cancellation skips worker
creation; active cancellation terminates its worker, and the concurrency slot
remains occupied until termination finishes. Worker errors propagate to the
existing attachment-routing error handling. PDF/Office parsing keeps its
existing path.

`MediaAnalysisService` caches compact chat analysis by file identity/version and
the ASR, Vision, OCR, and execution-budget configuration. A repeated turn does
not duplicate preprocessing, and configuration changes invalidate the cache.
The local stages (transcript, frame plan, per-frame OCR text) are also cached by
file content (a full-file XXH3 hash), so the stored copy a send analyzes reuses
work done on the picked file, and two files that differ anywhere never share
results. A stored entry's hash is cached per file version; a picked file is
hashed on every pass, its compact analysis is keyed by that hash as well, and a
pass whose file changes while it runs drops its results. A frame whose OCR fails is retried
once and otherwise left for the next run; text already read is kept.

Attaching audio or video in the chat composer starts that local pass through
`file_processing.media.prepare` and shows a spinner on the file card. That pass
stays on the device: it makes no vision calls and runs OCR only with a builtin
processor, leaving a remote OCR processor to the send. A send waits for a
running pass and then adds the vision calls and any remote OCR.
While a turn's attachments are analyzed, before the model stream opens, the
stage is published to the shared cache key `message.media_analysis.<messageId>`,
and the reply placeholder shows it.

`read_file` reaches the full timestamped analysis through the same service and
cache key. Its first page (no `offset`) analyzes; later pages reuse that page's
text for 30 minutes, so a partial analysis, which the service does not cache,
is neither re-run nor allowed to shift offsets between pages.

## Capability resolution

`resolveNativeFileSupport`
(`src/main/ai/runtime/aiSdk/params/nativeFileSupport.ts`) derives the
"native" column from `(provider, model, resolved endpoint/runtime converter)`:
image rides on the model capability (`isVision`, `@shared/utils/model`);
audio/video require both the model capability and support from the selected AI
SDK converter. PDF additionally requires a first-party provider
(`supportsNativePdf`). There is no `pdf-compatibility` middleware — native PDFs
pass through inline, non-native PDFs go through extraction.

## Invariants

- Content visibility never depends on a tool call.
- `fileEntryId` never reaches the model (filename in, filename out).
- Native modalities keep provider-native handling.
- Models not configured for image input never receive native image parts.
- Per-turn context is bounded by the cap.
