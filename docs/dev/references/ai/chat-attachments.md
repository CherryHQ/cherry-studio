---
description: Per-attachment routing to native file parts or capped extracted text, with read_file paging for truncated overflow
sources:
  - src/main/ai/messages/attachmentRouting.ts
  - src/main/ai/messages/attachmentBudget.ts
  - src/main/ai/messages/attachmentInlineBudget.ts
  - src/main/ai/messages/attachmentWorkerClient.ts
  - src/main/ai/messages/attachmentTextExtraction.ts
  - src/main/ai/messages/fileProcessor.ts
  - src/main/ai/runtime/aiSdk/params/nativeFileSupport.ts
  - src/main/ai/runtime/aiSdk/params/features/cherryInImageCompression.ts
  - src/main/ai/runtime/aiSdk/params/features/openaiVideo.ts
  - src/main/ai/tools/adapters/aiSdk/builtin/ReadFileTool.ts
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
| audio | otherwise | short note ("can't process audio") |
| video | model and resolved endpoint are video-capable | native video part (inline) |
| video | otherwise | short note ("can't process video") |
| unknown extension with binary content (zip/exe/…) | — | short note ("unsupported file type") |

- **Native** → the file part is left in place and materialized as a `data:` URL
  by `materializeNativeFilePart` (`src/main/ai/messages/fileProcessor.ts`), which
  also normalizes the `mediaType` to the on-disk MIME. The provider gets the real
  file as a user-message part. For GPT-6.3 Astra on the OpenAI Responses adapter,
  audio is sent as native audio. Video is uploaded to the configured provider's
  Files API and sent as a server video reference with the native `video_read` tool.
  Uploads reuse the request credentials and transport, are deduplicated within
  the request, and expire after 24 hours. Local attachments remain unchanged;
  later turns upload from those attachments again. Upload errors or cancellation
  stop generation. The adapter inspects materialized parts, including files whose
  original MIME was generic. A caller-owned `video_read` function causes an
  explicit invalid-request error before upload; it is never overwritten. A disabled
  or filtered-out hosted tool also rejects video before upload. Text-only requests
  do not register the hosted video tool, and `disableTools` is respected.
  Responses audio is checked against the adapter's supported MIME types and a
  50 MiB encoded data-URL limit. Unsupported or oversized historical audio becomes
  a readable omission note. The chat composer restricts Astra audio to MP3, WAV,
  and OGG and checks base64 growth before accepting a send or new edited attachment.
  It resolves the provider route even when synced model endpoint metadata is absent.
  Serving adapters also apply the audio guard when a cross-model retry preserves
  audio from another primary model.
  Subscription Codex routes retain text/image input only. OpenRouter Astra keeps
  audio but excludes video; Vercel AI Gateway Astra keeps text/image only.
  AiHubMix Astra Responses accepts native audio with the same format and size
  checks; video remains gated because its Files API cannot host these uploads.
  Locally decoded PNG, JPEG, WebP, and GIF images are byte-clamped in
  `validateImage` before the request bytes leave the main process: sizes over
  the raw per-image byte cap (`MODEL_IMAGE_MAX_BYTES` in `fileProcessor.ts`,
  the observed OpenAI-compatible limit) first try a same-dimension JPEG/WebP re-encode
  (`reencodeImageSameDimensions`, EXIF orientation applied) and use it when
  it fits the cap, preserving the presented geometry; only when that still
  exceeds the cap are they downscaled until they fit (format-preserving,
  GIF/WebP animation preserved), with a short edge below the 15 px
  attachment compatibility target padded with opaque white. Stored FileEntry
  and persisted message part bytes remain unchanged. Edge sizing is
  deliberately not applied in `validateImage`: the downstream
  provider-specific layers (outbound media budget and the CherryIN
  compression middleware below) own edge policy, so a universal resize here
  would defeat their cross-provider fallback isolation, tall-screenshot
  readability protection, and caller-owned preserve-geometry handling.
  (`clampImageToByteBudget` itself still enforces the 2000 px model-bound
  edge by default for callers that want both caps.) An animated PNG over the
  byte cap cannot be shrunk, because a sharp resize would drop its frames.
  Within the raw cap it passes materialization intact; downstream outbound
  compaction likewise preserves its frames unless its base64 wire length
  exceeds the encoded ceiling (10 MB), where the first frame is rescued as
  a still rather than dispatching a payload the provider would reject. An
  image that still exceeds the byte cap after downscaling to the 256 px
  floor is replaced by a named omission note (agent runtimes keep the local
  file reference) instead of reaching the provider. The raw-byte cap is not
  a universal provider ceiling — transports with lower base64-encoded limits
  (e.g. Anthropic/Bedrock) can still reject a near-cap image, and a
  per-provider cap table is future work. Compliant images and inputs outside
  the strict decoder, including remote URLs and AVIF/HEIC, pass through
  unchanged; images that cannot be padded are also sent unchanged. Each
  decision (valid, rejected, too-large, or padded) is cached by a SHA-256
  digest of the data URL in a bounded 512-entry LRU (resized URLs also
  byte-bounded), so a history image repeated across model calls is decoded
  only once and a cached too-large rejection is rebuilt with the caller's
  filename without re-decoding. This prevents providers such as
  Volcengine Ark from rejecting the whole request and aborting the turn when an
  image edge is below their minimum. For CherryIN requests, the serving model's
  `cherryin-image-compression` request middleware
  (`src/main/ai/runtime/aiSdk/params/features/cherryInImageCompression.ts`)
  compresses inline user-message images right before dispatch. Standard chat
  uses `full` mode to downscale long edges above 2000 px while protecting short
  edges >= 768 px up to 4096 px on tall screenshots. It skips downscales that
  would breach the 15 px minimum edge. Caller-owned and gateway contexts use
  `preserve-geometry` mode to keep exact pixel dimensions.
  Resized images use JPEG q82 for fully opaque images and PNG level 9 for images
  with any transparency. Without resizing, the middleware only re-encodes
  opaque images >= 64 KiB and transparent PNGs >= 128 KiB, using the same
  formats. Both modes keep the original unless the replacement base64 is
  strictly shorter. Placing compression on the serving
  model's middleware keeps the upstream prompt untouched so cross-provider
  fallbacks never inherit compressed bytes from CherryIN, while a CherryIN
  fallback still compresses on its own attempt. Animated GIF/WebP inputs and
  image generation/editing paths stay untouched; `imageValidations` remains a
  512-entry validation cache (byte-bounded as described above), while compressed
  payloads live in a separate 32 MiB byte-bounded LRU (skipping single outputs
  above 4 MiB, with a separate 512-entry lightweight cache for unchanged
  decisions). The middleware compresses whatever inline bytes reach it, so on
  paths that pass through `materializeNativeFilePart` the byte-cap clamp has
  already applied (same-dimension re-encode first, format-preserving
  downscale only as fallback) and any CherryIN re-encode is a second,
  provider-specific pass.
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
`.config`, `.yaml`, `.toml`, `.ini`) — with `audioExts`/`videoExts` added only
when the active model(s) support that modality. That union covers C# (`.cs`),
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

Extracted text is bounded so multi-turn context stays in control:

- text ≤ cap → inlined in full.
- text > cap → inline the first `cap` chars + a trailer:
  - tool-capable model: `[truncated N/total — call read_file("name", offset=N) for more]`
  - otherwise: `[truncated N/total]`

The request uses the smaller of the model or provider's `maxInputTokens` and
the context window after reserving output tokens. If only one limit is known,
that limit applies. After a safety margin and the cost of system text, tools,
history, and native media, attachments share the remaining budget. A worker
prices attachment bodies by UTF-8 byte length as a conservative token bound;
small files fit whole and larger files share the remainder. It selects a
Unicode-safe fitting prefix without whole-body BPE or repeated prefix counting.
This can inline less text than exact token counting, especially for ASCII.

Without a computable request budget, the fallback cap is 8k characters per file.

## `read_file` — text-only overflow tool

`src/main/ai/tools/adapters/aiSdk/builtin/ReadFileTool.ts`, using the
per-request attachment allow-list from the tool-call context.

- Input `{ filename, offset?, limit? }`. The `filename` is the model-facing
  **handle** (unique, normalized — see `collectFileAttachments`), resolved to an
  entry id against a per-request allow-list. The model never sees or guesses
  entry ids, and can only read files attached to the current conversation.
- Returns **text only** (extracted / OCR), paginated. Errors are sanitized to
  filename-level messages; details are logged, not returned.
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
