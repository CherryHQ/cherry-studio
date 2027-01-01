import { createHash } from 'node:crypto'

import { gt } from 'semver'

import type { LocalModelRelease, BundleFile, ModelProvenance } from '@cherrystudio/provider-registry'
import { bundledModelAssets } from '@cherrystudio/provider-registry/data'
import type { PathKey } from '@main/core/paths/pathRegistry'
import { LOCAL_EMBEDDING_DIMENSIONS } from '@shared/data/presets/localEmbedding'
import { type LocalLlmModel, localLlmModelFromRelease } from '@shared/data/presets/localLlm'
import {
  type BuiltinLocalModelBundleId,
  type LocalModelBundleId,
  type LocalModelHardwareVendor
} from '@shared/data/presets/localModel'

import { engineDefinitions } from '../engines/registry'
import { chatRuntime, type ChatBinding, type NativeBinding } from '../runtime/modelRuntime'

/**
 * A bundle groups the files installed, verified and removed together for one task.
 */
interface BundleBase {
  id: LocalModelBundleId
  /** Install root; every {@link BundleFile.relPath} resolves under it. */
  installDirKey: PathKey
  /** Optional per-model root segment under {@link installDirKey} to isolate model removal. */
  rootSubdir?: string
  /** Subdirectory of the install root the files actually live in. Present only where a
   * loader dictates the layout — transformers.js resolves a model relative to the
   * directory holding its `config.json`, and that directory is named after the repo. */
  installSubdir?: string
  /** A subdirectory an earlier release installed this bundle into. Still accepted so an
   * upgrade never re-downloads, and lifted into {@link installSubdir} opportunistically.
   * Removable once the upgrade window has passed. */
  legacyInstallSubdir?: string
  files: BundleFile[]
  provenance?: ModelProvenance
}

type BuiltinBundle = BundleBase & NativeBinding

function builtinDisplay(bundle: (typeof LOCAL_MODEL_BUNDLES)[BuiltinLocalModelBundleId]) {
  const { display, runtime } = bundle
  const { files, provenance }: BundleBase = bundle
  const sources = files.flatMap((file) => file.sources ?? [])
  const hf = sources.find((source) => source.source === 'huggingface')
  const ms = sources.find((source) => source.source === 'modelscope')
  const repository = 'repository' in display ? display.repository : (hf?.repo ?? files[0]?.repo)
  const revision = 'revision' in display ? display.revision : (hf?.revision ?? 'main')
  const modelScope =
    'modelScope' in display
      ? display.modelScope
      : ms
        ? { repo: ms.repo, revision: ms.revision }
        : repository && files[0]?.repo
          ? { repo: repository, revision: 'master' }
          : undefined
  return {
    ...display,
    ...(bundle.task === 'embedding' && { dimensions: LOCAL_EMBEDDING_DIMENSIONS }),
    engine: runtime.engine,
    repository,
    revision,
    modelScope,
    license: provenance?.license.spdx,
    repoLinks: [
      ...new Set(
        [
          repository,
          ...files.map((file) => file.repo),
          ...sources.filter((source) => source.source === 'huggingface').map((source) => source.repo)
        ].filter((repo): repo is string => !!repo)
      )
    ],
    files: files.flatMap(({ relPath, sizeBytes }) => (sizeBytes === undefined ? [] : [{ relPath, sizeBytes }]))
  }
}

export interface ChatBundle extends BundleBase, ChatBinding {
  weightsDir?: string
  releaseId: string
  release: LocalModelRelease
  installDirKey: 'feature.llm.models'
  rootSubdir: string
  installSubdir: string
  tunedFor?: LocalModelHardwareVendor
}

export type ModelBundle = BuiltinBundle | ChatBundle

/**
 * On-disk presence of a bundle. Derived from the filesystem on demand rather than
 * recorded in a database: a stored flag drifts the moment a user clears the directory,
 * and the recovery path for "DB says installed, disk disagrees" is worse than a scan.
 *
 * Scanning checks existence and {@link BundleFile.minBytes}, never sha256 — hashing
 * ~700MB of weights on every status query would trade a correct answer for an unusable one.
 * Checksums are enforced where the bytes arrive, in the download path.
 */
export type InstallState =
  | { status: 'not_installed' }
  | { status: 'incomplete'; missingFiles: string[] }
  | { status: 'installed' }
  | { status: 'unsupported' }

export const LOCAL_MODEL_BUNDLES = {
  'kokoro-multi-lang-v1.1': {
    ...bundledModelAssets['kokoro-multi-lang-v1.1'],
    installDirKey: 'feature.tts.kokoro',
    runtime: { engine: 'sherpa-onnx', architecture: 'kokoro' }
  },
  'qwen3-asr-1.7b-8bit': {
    ...bundledModelAssets['qwen3-asr-1.7b-8bit'],
    installDirKey: 'feature.asr.qwen3',
    runtime: { engine: 'mlx', architecture: 'qwen3-asr' }
  },
  'x-asr-zh-en-960ms-int8': {
    ...bundledModelAssets['x-asr-zh-en-960ms-int8'],
    installDirKey: 'feature.asr.x_asr',
    runtime: { engine: 'sherpa-onnx', architecture: 'streaming-zipformer' }
  },
  'hy-mt3-1.8b-q4_k_m': {
    ...bundledModelAssets['hy-mt3-1.8b-q4_k_m'],
    installDirKey: 'feature.translation.hy_mt3',
    runtime: { engine: 'llama-server' }
  },
  'nemotron-3-diarization-q4': {
    ...bundledModelAssets['nemotron-3-diarization-q4'],
    installDirKey: 'feature.diarization.nemotron',
    runtime: { engine: 'onnx-diarization' }
  },
  'qwen3-tts-0.6b-customvoice-8bit': {
    ...bundledModelAssets['qwen3-tts-0.6b-customvoice-8bit'],
    installDirKey: 'feature.tts.qwen3',
    runtime: { engine: 'mlx', architecture: 'qwen3-tts' }
  },
  'qwen3-embedding-0.6b': {
    ...bundledModelAssets['qwen3-embedding-0.6b'],
    installDirKey: 'feature.embedding.models',
    // transformers.js loads a model from the directory holding its config.json, and
    // earlier releases let it name that directory after the repo. Keeping the same layout
    // is what lets existing installs upgrade without re-fetching 614MB.
    installSubdir: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    // ModelScope downloads used to nest one more level, because transformers.js appends
    // any revision that is not `main`.
    legacyInstallSubdir: 'onnx-community/Qwen3-Embedding-0.6B-ONNX/master',
    runtime: { engine: 'transformers', dtype: 'q8' }
  },
  'pp-ocrv6-medium': {
    ...bundledModelAssets['pp-ocrv6-medium'],
    installDirKey: 'feature.ocr.paddleocr',
    runtime: { engine: 'paddle-ocr' }
  },
  'funasr-nano-int8': {
    ...bundledModelAssets['funasr-nano-int8'],
    installDirKey: 'feature.asr.funasr',
    runtime: { engine: 'sherpa-onnx', architecture: 'funasr-nano' }
  },
  'astrlink-guard-int8': {
    ...bundledModelAssets['astrlink-guard-int8'],
    installDirKey: 'feature.redaction.models',
    runtime: { engine: 'onnx-ner' }
  }
} as const satisfies Record<BuiltinLocalModelBundleId, BuiltinBundle>

export const builtinModelRecords = Object.values(LOCAL_MODEL_BUNDLES).map((bundle) => ({
  id: bundle.id,
  bundle,
  display: builtinDisplay(bundle)
}))

export function findBuiltinBundle(id: LocalModelBundleId): BuiltinBundle | undefined {
  return Object.hasOwn(LOCAL_MODEL_BUNDLES, id) ? LOCAL_MODEL_BUNDLES[id as BuiltinLocalModelBundleId] : undefined
}

export function getBuiltinBundle(id: LocalModelBundleId): BuiltinBundle {
  const bundle = findBuiltinBundle(id)
  if (!bundle) throw new Error(`Unknown local model bundle: ${id}`)
  return bundle
}

export interface ChatModelRecord {
  id: string
  bundle: ChatBundle
  llmModel: LocalLlmModel
  display: Pick<
    LocalModelRelease,
    'name' | 'summary' | 'vendor' | 'adaptedBy' | 'quant' | 'repoLinks' | 'modelId' | 'format'
  > & {
    modelScope?: { repo: string; revision: string }
    repository?: string
    revision?: string
    license?: string
    files: { relPath: string; sizeBytes: number }[]
  }
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

// Mirrors, presentation and hardware recommendations can change without replacing an installation.
function chatReleaseId(entry: LocalModelRelease) {
  const { temperature, topP, topK, presencePenalty } = entry.sampling
  return digest({
    id: entry.id,
    modelId: entry.modelId,
    format: entry.format,
    architecture: entry.architecture,
    files: entry.files.map(({ key, relPath, sha256, sizeBytes }) => [key, relPath, sha256, sizeBytes]),
    engine: entry.engine,
    ...('runtime' in entry && {
      runtime: { ...entry.runtime, url: undefined },
      options: engineDefinitions[entry.engine].releaseOptions?.(entry)
    }),
    contextWindow: entry.contextWindow,
    contextSize: entry.contextSize,
    inputModalities: [...new Set(entry.inputModalities)].sort(),
    functionCall: entry.functionCall ?? false,
    thinkingToggle: entry.thinkingToggle ?? false,
    sampling: [temperature, topP, topK, presencePenalty]
  })
}

function runtimeBundleFile(
  runtime: { url: string; sha256: string; sizeBytes: number },
  upgrading: boolean
): BundleFile {
  const { url, sha256, sizeBytes } = runtime
  return {
    key: 'runtime',
    relPath: upgrading ? `runtimes/${sha256}.tgz` : 'runtime.tgz',
    sha256,
    sizeBytes,
    minBytes: sizeBytes,
    weight: Math.ceil(sizeBytes / 1_000_000),
    urls: [url]
  }
}

export function runtimeUpgrade(installed?: ChatBundle, available?: ChatBundle) {
  const next = available?.release
  const current = installed?.release
  if (
    !installed ||
    !current ||
    !next ||
    !('runtime' in current) ||
    !('runtime' in next) ||
    current.engine !== next.engine ||
    current.runtime.target !== next.runtime.target ||
    !gt(next.runtime.version, current.runtime.version) ||
    chatReleaseId({ ...current, runtime: next.runtime }) !== available?.releaseId
  )
    return
  return materializeChatModel(next, installed.installSubdir).bundle
}

export function materializeChatModel(entry: LocalModelRelease, weightsDir?: string): ChatModelRecord {
  const files: BundleFile[] = entry.files.map((file) => ({
    ...file,
    minBytes: file.sizeBytes,
    weight: Math.ceil(file.sizeBytes / 1_000_000)
  }))
  if ('runtime' in entry) files.push(runtimeBundleFile(entry.runtime, Boolean(weightsDir)))
  const bundle: ChatBundle = {
    id: entry.id,
    task: 'llm',
    installDirKey: 'feature.llm.models',
    rootSubdir: entry.id,
    ...(weightsDir && { weightsDir }),
    installSubdir: weightsDir ?? digest(files.map(({ relPath, sha256 }) => [relPath, sha256])),
    releaseId: chatReleaseId(entry),
    release: entry,
    provenance: entry.provenance,
    ...(entry.tunedFor && { tunedFor: entry.tunedFor }),
    runtime: chatRuntime(entry),
    files
  }

  return describeChatBundle(bundle)
}

// File sets can be reused across releases with different inference settings.
export function sameChatRelease(a: ChatBundle, b: ChatBundle): boolean {
  return a.releaseId === b.releaseId
}

export function describeChatBundle(bundle: ChatBundle): ChatModelRecord {
  const entry = bundle.release
  const llmModel = { ...localLlmModelFromRelease(entry), ...engineDefinitions[entry.engine].capabilities?.(entry) }
  const { name, summary, vendor, quant, repoLinks } = entry
  const sources = entry.files.flatMap((file) => file.sources)
  const source = sources.find((item) => item.source === 'huggingface')
  const ms = sources.find((item) => item.source === 'modelscope')
  const display = {
    name,
    summary,
    vendor,
    quant,
    repoLinks,
    modelId: entry.modelId,
    format: entry.format,
    adaptedBy: entry.adaptedBy,
    modelScope: ms && { repo: ms.repo, revision: ms.revision },
    repository: source?.repo,
    revision: source?.revision,
    license: entry.provenance?.conversion?.license.spdx ?? entry.provenance?.license.spdx,
    files: entry.files.map(({ relPath, sizeBytes }) => ({ relPath, sizeBytes }))
  }

  return { id: entry.id, bundle, llmModel, display }
}

/** One file of a bundle by its stable {@link BundleFile.key}. Throws on an unknown key
 * so a renamed file surfaces at the call site instead of as a silent `undefined` path. */
export function bundleFile(bundle: ModelBundle, key: string): ModelBundle['files'][number] {
  const file = bundle.files.find((entry) => entry.key === key)
  if (!file) throw new Error(`bundle "${bundle.id}" has no file with key "${key}"`)
  return file
}
