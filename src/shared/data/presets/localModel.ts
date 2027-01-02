import type { ModelTask } from '@cherrystudio/provider-registry'
import type { bundledModelAssets } from '@cherrystudio/provider-registry/data'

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
export const LOCAL_MODEL_ERROR_CODES = ['download_failed', 'incomplete_cache', 'insufficient_disk'] as const
export type LocalModelErrorCode = (typeof LOCAL_MODEL_ERROR_CODES)[number]

export const LOCAL_MODEL_STATUS_HINT_CODES = ['missing_shared_runtime'] as const
export type LocalModelStatusHintCode = (typeof LOCAL_MODEL_STATUS_HINT_CODES)[number]

export const LOCAL_INFERENCE_RUNTIMES = ['llama-server', 'onnxruntime-node', 'mlx-node', 'sherpa-onnx'] as const

/** GPU vendors a chat model can be tuned for, and that this machine's chat runtime can run on. */
export const LOCAL_MODEL_HARDWARE_VENDORS = ['amd', 'nvidia', 'intel', 'apple'] as const
export type LocalModelHardwareVendor = (typeof LOCAL_MODEL_HARDWARE_VENDORS)[number]

/** What a `downloading` attempt is busy with: checking space and sources, fetching the
 * shared runtime, fetching the model's own files, or verifying checksums. */
export const LOCAL_MODEL_DOWNLOAD_STAGES = ['preparing', 'runtime', 'weights', 'verifying'] as const
export type LocalModelDownloadStage = (typeof LOCAL_MODEL_DOWNLOAD_STAGES)[number]

export interface LocalModelDownloadFailureDetail {
  target: string
  attempts: { url: string; status?: number; reason: string }[]
}

/** Main-owned status projected to every renderer window through Shared Cache. */
export interface LocalModelStatusSnapshot {
  status: LocalModelStatus
  percent: number
  remainingDownloadBytes?: number
  /** Remaining transfer bytes, excluding installed files and verified ranges. */
  downloadPlan?: {
    weights: number
    projector: number
    runtime: number
    decoder: number
    accelerator: number
  }
  missingAccelerator?: boolean
  runtimePercent?: number
  /** Model files already on disk for a bundle that is not ready; resuming skips them. */
  keptBytes?: number
  /** Set only while `downloading`. */
  stage?: LocalModelDownloadStage
  /** Host of the mirror serving the model files, once the weights stage has picked one. */
  source?: string
  /** Current download throughput in bytes/sec while transferring model weights. */
  bytesPerSecond?: number
  /** Estimated remaining seconds while transferring model weights. */
  etaSeconds?: number
  errorCode?: LocalModelErrorCode
  errorDetail?: LocalModelDownloadFailureDetail
  hintCode?: LocalModelStatusHintCode
}

/** Terminal result returned to every caller awaiting the shared download. */
export const LOCAL_MODEL_DOWNLOAD_RESULTS = ['ready', 'cancelled'] as const
export type LocalModelDownloadResult = (typeof LOCAL_MODEL_DOWNLOAD_RESULTS)[number]

/** What keeps a model from being deleted: a knowledge base that is set up with it, or work that is running. */
export const LOCAL_MODEL_REMOVAL_BLOCKERS = [
  'knowledge_base',
  'recognition',
  'translation',
  'interpretation',
  'chat'
] as const
export type LocalModelRemovalBlocker = (typeof LOCAL_MODEL_REMOVAL_BLOCKERS)[number]
export type LocalModelRemoval = { removed: true } | { removed: false; reason: LocalModelRemovalBlocker }

/** Whether a chat model's estimated memory need fits this machine. Says nothing about speed or answer quality. */
export const LOCAL_CHAT_MODEL_FITS = ['recommended', 'runnable', 'not_recommended', 'unverified'] as const
export type LocalChatModelFit = (typeof LOCAL_CHAT_MODEL_FITS)[number]

/** Desktop-native bundles. GGUF presets are declared by Provider Registry. */
export type BuiltinLocalModelBundleId = keyof typeof bundledModelAssets
export type LocalModelBundleId = BuiltinLocalModelBundleId | (string & {})

export const LOCAL_MODEL_BUNDLE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/

/** Validates both built-in IDs and dynamic cloud-delivered bundle IDs as safe directory/route keys. */
export function isValidLocalModelBundleId(id: string): boolean {
  return LOCAL_MODEL_BUNDLE_ID_PATTERN.test(id) && !id.includes('..')
}

export type LocalModelStatusSnapshots = Partial<Record<LocalModelBundleId, LocalModelStatusSnapshot>>
export const LOCAL_MODEL_STATUS_CACHE_KEY = 'local_model.statuses' as const
export const DIARIZATION_CIRCUIT_CACHE_KEY = 'local_model.diarization_circuit_open' as const
export const LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY = 'local_model.registry_revision' as const

/**
 * Default recommendations for consumers that do not expose model selection.
 * This mapping does not limit the catalog or override an explicit selection.
 *
 * Shared by main and renderer as the single mapping, and checked against the catalog so
 * the two cannot drift.
 */
export const LOCAL_REDACTION_BUNDLE_ID = 'astrlink-guard-int8' as const

export const DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK = {
  embedding: 'qwen3-embedding-0.6b',
  ocr: 'pp-ocrv6-medium',
  asr: 'funasr-nano-int8',
  tts: 'qwen3-tts-0.6b-customvoice-8bit',
  llm: 'qwen3.5-4b-q4_k_m',
  redaction: LOCAL_REDACTION_BUNDLE_ID,
  translation: 'hy-mt3-1.8b-q4_k_m',
  diarization: 'nemotron-3-diarization-q4'
} as const satisfies Record<ModelTask, LocalModelBundleId>
