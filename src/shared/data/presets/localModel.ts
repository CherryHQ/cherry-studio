/**
 * Shared vocabulary for the downloadable local-model subsystem — the settings
 * download cards and their `local_model.*` IPC. The embedding model/provider
 * identity lives in `localEmbedding.ts`.
 */

/**
 * Download/availability state of a local model, shared by the settings model
 * cards. `unsupported` means the current platform/arch can't run inference at
 * all (e.g. Intel Mac — onnxruntime-node ships no darwin-x64 binding); the
 * cards hide rather than offering a download that would fail.
 */
export const LOCAL_MODEL_STATUSES = ['not_downloaded', 'downloading', 'ready', 'error', 'unsupported'] as const
export type LocalModelStatus = (typeof LOCAL_MODEL_STATUSES)[number]

/** Why a card shows `error`: the last download failed this session, or files on
 * disk exist but cannot form a usable model (e.g. a download interrupted before
 * the last restart). The cards pick their notice text by this code. */
export const LOCAL_MODEL_ERROR_CODES = ['download_failed', 'incomplete_cache'] as const
export type LocalModelErrorCode = (typeof LOCAL_MODEL_ERROR_CODES)[number]

export const LOCAL_MODEL_STATUS_HINT_CODES = ['missing_shared_runtime'] as const
export type LocalModelStatusHintCode = (typeof LOCAL_MODEL_STATUS_HINT_CODES)[number]

/** Main-owned status projected to every renderer window through Shared Cache. */
export interface LocalModelStatusSnapshot {
  status: LocalModelStatus
  percent: number
  errorCode?: LocalModelErrorCode
  hintCode?: LocalModelStatusHintCode
}

/** Terminal result returned to every caller awaiting the shared download. */
export const LOCAL_MODEL_DOWNLOAD_RESULTS = ['ready', 'cancelled'] as const
export type LocalModelDownloadResult = (typeof LOCAL_MODEL_DOWNLOAD_RESULTS)[number]

/**
 * What a local model does. Capabilities classify models; execution and installation
 * address a selected bundle. Multiple bundles may provide the same capability.
 */
export const LOCAL_MODEL_CAPABILITIES = ['embedding', 'ocr', 'asr', 'tts'] as const
export type LocalModelCapability = (typeof LOCAL_MODEL_CAPABILITIES)[number]

/**
 * What a user *installs*: the addressing key of the whole management plane — status,
 * download, cancel, remove and shared status snapshots. Adding a model means adding an
 * id here and a catalog entry beside it, not another IPC route or another card.
 *
 * Kept in sync with `src/main/ai/localModel/catalog/catalog.ts` by construction: the
 * catalog's own bundle-id type is this one, so an unlisted id fails to typecheck.
 */
export const LOCAL_MODEL_BUNDLE_IDS = [
  'qwen3-embedding-0.6b',
  'pp-ocrv6-medium',
  'pp-ocrv6-medium-cyrillic',
  'funasr-nano-int8',
  'qwen3-asr-1.7b-8bit',
  'qwen3-tts-0.6b-customvoice-8bit',
  'kokoro-multi-lang-v1.1'
] as const
export type LocalModelBundleId = (typeof LOCAL_MODEL_BUNDLE_IDS)[number]

export type LocalModelStatusSnapshots = Partial<Record<LocalModelBundleId, LocalModelStatusSnapshot>>
export const LOCAL_MODEL_STATUS_CACHE_KEY = 'local_model.statuses' as const

/**
 * Default recommendations for consumers that do not expose model selection.
 * This mapping does not limit the catalog or override an explicit selection.
 *
 * Shared by main and renderer as the single mapping, and checked against the catalog so
 * the two cannot drift.
 */
export const DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY = {
  embedding: 'qwen3-embedding-0.6b',
  ocr: 'pp-ocrv6-medium',
  asr: 'funasr-nano-int8',
  tts: 'qwen3-tts-0.6b-customvoice-8bit'
} as const satisfies Record<LocalModelCapability, LocalModelBundleId>

export const LOCAL_OCR_MODEL_BUNDLE_IDS = [
  DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY.ocr,
  'pp-ocrv6-medium-cyrillic'
] as const satisfies readonly LocalModelBundleId[]
export type LocalOcrModelBundleId = (typeof LOCAL_OCR_MODEL_BUNDLE_IDS)[number]

export function resolveLocalOcrBundleId(value: unknown): LocalOcrModelBundleId {
  return LOCAL_OCR_MODEL_BUNDLE_IDS.find((id) => id === value) ?? DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY.ocr
}
