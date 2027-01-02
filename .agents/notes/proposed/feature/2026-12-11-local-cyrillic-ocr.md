# Agent Note: Local Cyrillic OCR

Status: proposed

English | [中文](2026-12-11-local-cyrillic-ocr.zh.md)

## Problem

The shipped `pp-ocrv6-medium` recognition dictionary has 18,708 entries and zero code points in U+0400–U+04FF. On the Russian scanned page in [#27217](https://github.com/CherryHQ/cherry-studio/issues/27217), detection retained the text geometry, but recognition kept only clause numbers and punctuation. The document processor returned those fragments as page text without signalling the loss.

The [all-empty OCR failure note](../../implemented/bug-fix/2026-12-01-local-document-ocr-empty-result.md) continues to own the case where the entire document produces no recognized text.

## Proposal

Offer a separately installed, opt-in PP-OCRv6 Cyrillic bundle. Su Yao (苏垚) approved shipping the local recognizer on 2026-12-11 at 20:46 CST. The downloadable bundle, persisted preference, path registry entry, detector reuse, settings across multiple pages, and best-effort collapse behavior make this a substantial feature whose behavior, ownership, acceptance criteria, alternatives, and risks require a Spec.

### Catalog

Use bundle ID `pp-ocrv6-medium-cyrillic`, capability `ocr`, and `requires: ['onnxruntime-node']`. The dedicated `installDirKey` is `feature.ocr.paddleocr_cyrillic`, resolving to `path.join(appUserDataRuntime, 'models', 'pp-ocrv6-cyrillic')` under `Runtime`, which is already in `USER_DATA_KEPT`.

```ts
({
  provenance: {
    license: {
      spdx: 'Apache-2.0',
      url: 'https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx/blob/56787d99816ae8a26017a04a3daf359a74900c3f/LICENSE'
    },
    upstream: {
      url: 'https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic',
      revision: 'd27719aed650c3d091682742d243632c363d9a5c'
    },
    conversion: {
      url: 'https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx',
      revision: '56787d99816ae8a26017a04a3daf359a74900c3f',
      license: {
        spdx: 'Apache-2.0',
        url: 'https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx/blob/56787d99816ae8a26017a04a3daf359a74900c3f/LICENSE'
      }
    }
  },
  files: {
    detection: {
      relPath: 'PP-OCRv6_medium_det.onnx',
      sha256: 'eb13b44b25bb36f89528b68720af8a61d9cf381176107f465db1757b65d086e1',
      sizeBytes: 62_032_837,
      minBytes: 1_000_000,
      weight: 59,
      sources: [
        { source: 'huggingface', repo: 'PaddlePaddle/PP-OCRv6_medium_det_onnx', revision: '61323801669c338b7891481ec7bac61ce31b576a', remoteFile: 'inference.onnx' },
        { source: 'hf-mirror', repo: 'PaddlePaddle/PP-OCRv6_medium_det_onnx', revision: '61323801669c338b7891481ec7bac61ce31b576a', remoteFile: 'inference.onnx' },
        { source: 'modelscope', repo: 'PaddlePaddle/PP-OCRv6_medium_det_onnx', revision: '8cb026ecab7a28b7f7e479dccd7f93ebe3ff47c1', remoteFile: 'inference.onnx' }
      ]
    },
    recognition: {
      relPath: 'PP-OCRv6_medium_rec_cyrillic.onnx',
      sha256: '7783d40db0a9a09a6c8bdd35bc707132b1308d6ad03e03e5ec174b8c14ca0920',
      sizeBytes: 62_764_959,
      minBytes: 1_000_000,
      weight: 60,
      sources: [
        { source: 'huggingface', repo: 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx', revision: '56787d99816ae8a26017a04a3daf359a74900c3f', remoteFile: 'inference.onnx' },
        { source: 'hf-mirror', repo: 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx', revision: '56787d99816ae8a26017a04a3daf359a74900c3f', remoteFile: 'inference.onnx' }
      ]
    },
    dictionary: {
      relPath: 'ppocrv6_cyrillic_dict.txt',
      sha256: 'e12f6431b18adab6688549491b4adb99692c8a06b3943955fbed3d4564620628',
      sizeBytes: 7_875,
      minBytes: 2_000,
      weight: 1,
      derivation: 'paddle_dict_from_inference_yml',
      sources: [
        { source: 'huggingface', repo: 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx', revision: '56787d99816ae8a26017a04a3daf359a74900c3f', remoteFile: 'inference.yml' },
        { source: 'hf-mirror', repo: 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx', revision: '56787d99816ae8a26017a04a3daf359a74900c3f', remoteFile: 'inference.yml' }
      ]
    }
  }
})
```

The binding decision records byte parity across each file’s listed mirrors using `lfs.oid` or `Sha256`, CDN `etag`, and the SHA-256 of the full `inference.yml` body. ModelScope returned HTTP 404 for Cyrillic recognition and is omitted, following `kokoro-multi-lang-v1.1`. The dictionary's `sizeBytes` describes the downloaded YAML. The derived text is 2,782 bytes, so its `minBytes` must be at most 2,782.

For a non-derived file with the same catalog SHA-256 in an installed sibling bundle, try its `file:` URL first. The download engine streams the local file through the existing verified atomic write, with pinned mirror fallback if the file is missing, unreadable, or corrupt. Cancellation stops acquisition before any fallback.

### Preference and consumers

Define `feature.local_model.ocr.model_id` in `scripts/data-classify/data/target-key-definitions.json` as `PreferenceTypes.LocalOcrModelBundleId` (`'pp-ocrv6-medium' | 'pp-ocrv6-medium-cyrillic'`), defaulting to `pp-ocrv6-medium`. Re-export the type in `src/shared/data/preference/preferenceTypes.ts` and generate `src/shared/data/preference/preferenceSchemas.ts` in Slice 1. Main uses `resolveSelectedOcrModelId()`. The renderer uses `resolveLocalOcrBundleId(usePreference(...))`. Missing and unknown values resolve to the standard bundle.

1. `OcrInferenceService.ts` defaults `recognize` to the selected model ID and passes it to both `this.run` and `resolveOcrModelPaths`.
2. `capabilityHooks.ts` retains model-specific runtime termination and demotes defaults only if the removed bundle is selected. Clear only `default_image_to_text` set to `local-paddleocr` and `default_document_to_markdown` set to `local-document`. Preserve the selection and non-local defaults.
3. `resolveProcessorConfig.ts` checks readiness of the selected OCR bundle in `assertProcessorUsable` and retains default-model readiness for other capabilities.
4. `localDocument/documentToMarkdown/handler.ts` resolves and checks the model ID once in `prepare()` and forwards it into `ocrPdfPagesToMarkdown`.
5. `pdfPageOcr.ts` passes the pinned model ID to `OcrInferenceService.recognize` for every page.
6. `localPaddleocr/imageToText/handler.ts` resolves and checks the model ID once in `prepare()` and forwards it to recognition.
7. `screenshot/recognizeText.ts` checks readiness and runs fallback recognition with the selected bundle.
8. `ProcessorPanel.tsx` adds an OCR Model selector with script coverage help and passes the selected ID to `LocalModelRequirement.tsx` for readiness and bundle-specific copy. Persist a ready choice immediately. For a missing model, save only after `LocalModelDownloadPopup.show()` succeeds. Cancel or failure preserves the working choice. The existing readiness effect commits any pending processor default.
9. Knowledge Base `FileProcessingSection.tsx` uses the selected bundle for `useLocalModel` and the download popup, with the matching subtitle.
10. `ScreenshotSettings.tsx` uses the selected bundle for `useLocalModel`.
11. `LocalModelsSection.tsx` adds Cyrillic metadata and shows script-coverage subtitles on OCR rows.

### Recognition width padding

The pinned Cyrillic recogniser decodes nothing through the tensor path this repo uses (resize to height 48, `w = max(8, round(48 × aspect))`, no width padding, `pixel / 127.5 - 1`, red channel replicated): a clean six-line Russian render returns `""`, `тл`, `р`. The publisher's preprocessing right-pads the normalised tensor with zeros to `max(640, floor(48 × aspect × 1.5))`; with that padding the same crops decode all six clauses exactly. The same padding applied to `pp-ocrv6-medium` changes CJK lines and one clause number, so it must be opt-in per bundle.

The option therefore lives in the `ppu-paddle-ocr` patch this repo already carries: `preprocessImage(..., widthPadding?: { minWidth, widthScale })`, forwarded from `RecognitionOptions.widthPadding` and honoured by both tensor builders, with the unpadded call path unchanged. Only `pp-ocrv6-medium-cyrillic` sets `{ minWidth: 640, widthScale: 1.5 }` in the catalog; `pp-ocrv6-medium` passes no override, so its tensor stays byte-identical. The patch stays a minimal addition beside the existing `onSessionFallback` hunk and is dropped when upstream exposes an equivalent option.

### Non-goals

- Automatic per-page script classification, dual-pass fallback, recognition-time downloads, and remote or cloud OCR routing.
- A `{ noCache: true }` option in `inferenceOcrHandlers.ts` or a fake-engine `noCache` test.
- A public `findInstalledFileBySha256` API on `LocalModelStorageService`, callbacks through `BundleInstaller`, a `COPYFILE_FICLONE` branch, or a `SharedArtifact` migration moving `PP-OCRv6_medium_det.onnx` out of `feature.ocr.paddleocr`.
- PP-OCRv5 mobile bundles or additional script packs for Arabic, Korean, Devanagari, Thai, Greek, or Hebrew.
- RAG schema or chunking changes, or PDF collapse notices in `local-paddleocr`, chat attachments, `ReadFileTool`, Translate, or screenshot OCR.
- Text-layer PDF extraction changes in `@firecrawl/anydoc` or `pdfjs`, `ppu-paddle-ocr` patches beyond the opt-in `widthPadding` option described above, Windows MSVC/VC++ runtime diagnostics, a package changeset, or adding `docs/dev/references/ai/local-models.md` to `translation-pairing.manifest.json`.

## Alternatives considered

- Warn only. The superseding product decision requires readable Cyrillic text, which a warning alone cannot recover.
- Use the 2.5 MB `tiny` Cyrillic variant. Its own model card misreads «Мир» as «Пир».
- Use official PP-OCRv5 mobile Cyrillic models. Their architecture generation requires a second engine beside this v6 pipeline.
- Detect the script automatically and run a second inference pass. Automatic downloads require network access, and a second model and pass double downloads and latency. An untagged raster of `MAMA` can be identical to `МАМА`, so recognition collapse cannot tell them apart.
- Ship both recognizers in one bundle. This would force a 62.8 MB download on users who never use Cyrillic. Using the Cyrillic dictionary for CJK would break recognition because it has zero CJK characters.

## Acceptance criteria

- AC1 — A scanned Russian page through `local-document` with the Cyrillic bundle selected yields Cyrillic body words next to clause numbers. (verification: implementation PR, real offline ONNX replay)
- AC2 — Pages the standard bundle already reads keep byte-identical output, and users who never select Cyrillic download nothing new. (verification: implementation PR, regression suite)
- AC3 — On a best-effort basis, a model-agnostic, localized, numbered page notice replaces stripped fragments only when enough body boxes exist and their recognition collapses to blanks, zero confidence, or sparse punctuation. Ambiguous and faint but readable covered pages keep their output. An untagged scan cannot prove the script's identity. This is a collapse heuristic, not a script classifier. (verification: implementation PR, calibration on real uncovered and faint covered scans)
- AC4 — Recognition runs fully locally with no remote OCR routing or recognition-time downloads. (verification: implementation PR, blocked-network ONNX replay and inference tests)
- AC5 — Every source has a pinned 40-character revision, every file has `sha256`, `sizeBytes`, and `minBytes`, and Apache-2.0 provenance pairs revisions with their own repositories. A dedicated `installDirKey` isolates removal, and removal clears only processor defaults using the removed bundle. (verification: implementation PR, catalog, acquisition, path, and removal tests)
- AC6 — Users can see script coverage wherever they choose an OCR model or read its description. (verification: implementation PR, renderer tests and interactive Electron verification)

## Risks

A six-line uncovered scan can yield only six wide boxes. Calibrate from the current collapse predicate against real ONNX output and retain only the safeguards justified by the uncovered and readable controls. Preserve the all-empty failure path and avoid erasing faint covered text.

All bundles share the English notice source string `OCR notice for page {{page}}: The selected local OCR model could not recognize this page's text; the page's script may not be supported by this model.`.

## Consequences

The second bundle adds about 62.8 MB of opt-in recognition weights plus the dictionary. With a valid standard detector installed, SHA-256 reuse avoids downloading the detector again. The single new preference defaults to `pp-ocrv6-medium`. RAG indexes the notice sentence in place of a replaced page's unreadable fragments.

## Verification

Open the bottom Spec PR from `main` at `398c29a4` through `gh-create-pr` with `Spec PR: This PR`. Its gates are `pnpm docs:check-notes`, `pnpm docs:check-pairing`, and `pnpm docs:check`. The scoped rule in [`.agents/notes/proposed/AGENTS.md`](../AGENTS.md) requires an explicit human `APPROVED` review on the Spec PR head before an implementation layer starts, and a material change to this note invalidates that approval. Use `gh-stack` to restack `fix/27217-local-ocr-unsupported-script` at `3a14a933` ([#27244](https://github.com/CherryHQ/cherry-studio/pull/27244)) on the Spec before running the two independently buildable and testable slices in order.

1. **Catalog, preference, detector reuse, and main-process consumers.** Generate the preference schema with `pnpm data:generate`, update the model-agnostic notice in the main locales with `pnpm i18n:sync`, and add minimal renderer model metadata and its English key to keep web typechecking green. Cover catalog, local mirror reuse and fallback, path isolation and reset, model switching, removal, processor readiness, document and image handlers, screenshot OCR, and offline inference in focused main Vitest suites. Run the real offline replay before UI work. Gates are `pnpm build:agent-runtimes`, focused main Vitest suites, `pnpm typecheck:node`, `pnpm typecheck:web`, `pnpm lint`, and `pnpm i18n:check`.
2. **Settings, Knowledge Base, screenshot UI, renderer localization, and reference docs.** Complete the selector, download and coverage UI, renderer tests, `pnpm i18n:sync` and translations, and the English-only `docs/dev/references/ai/local-models.md` update. Gates are focused renderer Vitest suites, `pnpm typecheck:web`, `pnpm i18n:check`, `pnpm lint`, `pnpm agent-notes:check-transition --base <spec-branch>`, `pnpm docs:check`, `pnpm change:scope --base <spec-branch>`, `pnpm docs:affected --base <spec-branch>`, and interactive Electron verification through `cherry-electron-dev`. Only the final layer with evidence for all six ACs moves the triplet to `implemented/feature/` and records that evidence.

The offline replay is required before merge. Generate image-only PDFs in scratch space with `@napi-rs/canvas` and PDF image XObjects, without text operators or committed binary fixtures. Provision temporary `userData` with `onnxruntime-node` and `pp-ocrv6-medium`. Capture baseline Markdown for `latin-cjk-control.pdf` and `faint-covered-form.pdf`, install Cyrillic, and assert zero remote detector requests when it reuses the installed detector. Block network requests with `undici`'s `BlockedDispatcher` or disconnect the network. Run the real `localDocumentToMarkdownHandler` from `prepare` to `execute` with `createPdfParser` and ONNX.

- Cyrillic on `russian-6line.pdf` (one 1240×1754 RGB page, black 32 px Arial or Helvetica Neue on white, five numbered clauses plus a contract ID) recovers `договор`, `Стороны`, `Оплата`, and `споры` beside clause numbers `1.7`–`3.1`, plus `RU-2026-01`.
- Standard on `latin-cjk-control.pdf` returns byte-identical baseline Markdown for the English, Simplified Chinese, and Japanese text. On `faint-covered-form.pdf`, it preserves readable English labels and clause numbers without a notice.
- Standard on `russian-6line.pdf` replaces the collapsed page with one notice, including when detection merges each line into a single wide box. Standard on `mixed-uncovered-middle.pdf` replaces only the uncovered Arabic page 2, leaving Latin page 1 and CJK page 3 byte-identical; the Cyrillic bundle reads page 1 and replaces pages 2 and 3 with the same notice, which is the mixed-script case a single pinned recogniser cannot cover.
