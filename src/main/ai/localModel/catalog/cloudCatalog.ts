import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { net } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import { regionService } from '@main/services/RegionService'
import { generateUserAgent } from '@main/utils/systemInfo'
import type { LocalLlmModel } from '@shared/data/presets/localLlm'
import type {
  BuiltinLocalModelBundleId,
  LocalChatModelFit,
  LocalModelCapability,
  LocalModelHardwareVendor
} from '@shared/data/presets/localModel'
import {
  isValidLocalModelBundleId,
  LOCAL_CHAT_MODEL_FITS,
  LOCAL_MODEL_BUNDLE_IDS,
  LOCAL_MODEL_CAPABILITIES,
  LOCAL_MODEL_HARDWARE_VENDORS
} from '@shared/data/presets/localModel'

import type { BundleFile, BundleFileSource, ModelBundle, ModelSourceId } from './types'

const logger = loggerService.withContext('LocalModelCloudCatalog')

export const CLOUD_CATALOG_SCHEMA_VERSION = 1
const REMOTE_BRANCH = 'x-files/local-models'
const REMOTE_FILE = `v${CLOUD_CATALOG_SCHEMA_VERSION}/catalog.json`

export const CLOUD_CATALOG_URL_GITHUB = `https://raw.githubusercontent.com/CherryHQ/cherry-studio/refs/heads/${REMOTE_BRANCH}/${REMOTE_FILE}`
export const CLOUD_CATALOG_URL_GITCODE = `https://raw.gitcode.com/CherryHQ/cherry-studio/raw/${encodeURIComponent(REMOTE_BRANCH)}/${REMOTE_FILE}`

export const DEFAULT_CLOUD_CATALOG_TTL_MS = 6 * 60 * 60 * 1000
export const CLOUD_CATALOG_FETCH_TIMEOUT_MS = 4000

const CLOUD_CACHE_SCHEMA_VERSION = 3
const BUILTIN_BUNDLE_ID_SET = new Set<string>(LOCAL_MODEL_BUNDLE_IDS)
const SUPPORTED_SOURCES = new Set<ModelSourceId>(['huggingface', 'hf-mirror', 'modelscope'])
const VALID_SHA256_RE = /^[a-f0-9]{64}$/i

export function resolveRemoteCatalogUrl(country: string): string {
  return country.toLowerCase() === 'cn' ? CLOUD_CATALOG_URL_GITCODE : CLOUD_CATALOG_URL_GITHUB
}

export async function resolveCloudCatalogUrl(): Promise<string> {
  const override = process.env.CHERRY_LOCAL_MODEL_CATALOG_URL?.trim()
  if (override) return override
  // Skip live RegionService/HTTP calls during Vitest runs unless explicitly overridden.
  if (process.env.VITEST) return ''
  return resolveRemoteCatalogUrl(await regionService.getCountry())
}

/** Static host specs evaluated locally against cloud `officialProfiles`. */
export const cloudCatalogHostSchema = z.object({
  platform: z.string(),
  arch: z.string(),
  cpu: z.string(),
  gpu: z.string().nullable(),
  ramBytes: z.number().nonnegative(),
  vramBytes: z.number().nonnegative().nullable()
})

export type CloudCatalogHostInfo = z.infer<typeof cloudCatalogHostSchema>

const cloudModelEngineSchema = z.enum(['llama-server', 'node-llama-cpp'])
const localizedTextSchema = z.union([z.string(), z.record(z.string(), z.string())])
const inputModalitySchema = z.enum(['text', 'image', 'audio', 'video'])
const samplingSchema = z.object({
  temperature: z.number().nonnegative().optional(),
  topP: z.number().min(0).max(1).optional(),
  topK: z.number().int().nonnegative().optional(),
  presencePenalty: z.number().optional()
})

const cloudModelSourceSchema = z.object({
  source: z.string().min(1),
  repo: z.string().min(1),
  revision: z.string().optional(),
  remoteFile: z.string().optional()
})

const cloudModelFileSchema = z.object({
  key: z.string().optional(),
  relPath: z.string().min(1),
  sha256: z.string().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  sources: z.array(cloudModelSourceSchema).optional()
})

const recommendationBlockSchema = z.object({
  fit: z.enum(LOCAL_CHAT_MODEL_FITS).nullable().optional(),
  priority: z.number().finite().optional(),
  contextSize: z.number().int().positive().optional(),
  suggestedContextSize: z.number().int().positive().optional(),
  reason: localizedTextSchema.optional()
})

const displayBlockSchema = z.object({
  name: localizedTextSchema.optional(),
  summary: localizedTextSchema.optional(),
  vendor: z.string().optional(),
  quant: z.string().optional(),
  repoLinks: z.array(z.string()).optional()
})

const llmBlockSchema = z.object({
  group: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  defaultContextSize: z.number().int().positive().optional(),
  inputModalities: z.array(inputModalitySchema).optional(),
  thinkingToggle: z.boolean().optional(),
  sampling: samplingSchema.optional()
})

const rawCloudModelSchema = z.object({
  id: z.string().refine(isValidLocalModelBundleId, 'Invalid local model bundle id'),
  capability: z.enum(LOCAL_MODEL_CAPABILITIES).optional(),
  name: localizedTextSchema.optional(),
  summary: localizedTextSchema.optional(),
  vendor: z.string().optional(),
  quant: z.string().optional(),
  repoLinks: z.array(z.string()).optional(),
  group: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  inputModalities: z.array(inputModalitySchema).optional(),
  thinkingToggle: z.boolean().optional(),
  sampling: samplingSchema.optional(),
  fit: z.enum(LOCAL_CHAT_MODEL_FITS).nullable().optional(),
  priority: z.number().finite().optional(),
  contextSize: z.number().int().positive().optional(),
  reason: localizedTextSchema.optional(),
  tunedFor: z.enum(LOCAL_MODEL_HARDWARE_VENDORS).nullable().optional(),
  engine: cloudModelEngineSchema.optional(),
  files: z.array(cloudModelFileSchema).optional(),
  recommendation: recommendationBlockSchema.nullable().optional(),
  display: displayBlockSchema.optional(),
  llm: llmBlockSchema.optional()
})

export type CloudCatalogModelFile = z.infer<typeof cloudModelFileSchema>
export type CloudLocalizedText = z.infer<typeof localizedTextSchema>

export interface CloudCatalogModelEntry {
  id: string
  capability?: LocalModelCapability
  name?: CloudLocalizedText
  summary?: CloudLocalizedText
  vendor?: string
  quant?: string
  repoLinks?: string[]
  group?: string
  contextWindow?: number
  inputModalities?: ('text' | 'image' | 'audio' | 'video')[]
  thinkingToggle?: boolean
  sampling?: {
    temperature?: number
    topP?: number
    topK?: number
    presencePenalty?: number
  }
  fit: LocalChatModelFit | null
  priority?: number
  contextSize?: number
  reason?: CloudLocalizedText
  tunedFor?: LocalModelHardwareVendor | null
  engine?: z.infer<typeof cloudModelEngineSchema>
  files?: CloudCatalogModelFile[]
}

const officialProfileMatchSchema = z.object({
  platform: z.string().min(1).optional(),
  arch: z.string().min(1).optional(),
  cpuPattern: z.string().min(1).optional(),
  gpuPattern: z.string().min(1).optional(),
  minRamGB: z.number().nonnegative().optional(),
  maxRamGB: z.number().nonnegative().optional(),
  minVramGB: z.number().nonnegative().optional(),
  maxVramGB: z.number().nonnegative().optional()
})

const officialProfileModelSchema = z.object({
  id: z.string().refine(isValidLocalModelBundleId, 'Invalid local model bundle id'),
  fit: z.enum(LOCAL_CHAT_MODEL_FITS).optional(),
  priority: z.number().finite().optional(),
  contextSize: z.number().int().positive().optional(),
  reason: localizedTextSchema.optional()
})

const officialProfileSchema = z.object({
  profileId: z.string().min(1),
  label: z.string().optional(),
  match: officialProfileMatchSchema,
  models: z.array(officialProfileModelSchema)
})

export type CloudOfficialProfileMatch = z.infer<typeof officialProfileMatchSchema>
export type CloudOfficialProfileModel = z.infer<typeof officialProfileModelSchema>
export type CloudOfficialProfile = z.infer<typeof officialProfileSchema>

export interface CloudCatalogSnapshot {
  version: string
  models: CloudCatalogModelEntry[]
  officialProfiles: CloudOfficialProfile[]
}

export interface DynamicCloudDisplay {
  name?: CloudLocalizedText
  summary?: CloudLocalizedText
  vendor?: string
  quant?: string
  repoLinks?: string[]
}

export interface DynamicCloudModelRecord {
  id: string
  bundle: ModelBundle
  llmModel: LocalLlmModel
  display: DynamicCloudDisplay
}

const storedEntrySchema = z.object({
  id: z.string().refine(isValidLocalModelBundleId, 'Invalid local model bundle id'),
  capability: z.enum(LOCAL_MODEL_CAPABILITIES).optional(),
  name: localizedTextSchema.optional(),
  summary: localizedTextSchema.optional(),
  vendor: z.string().optional(),
  quant: z.string().optional(),
  repoLinks: z.array(z.string()).optional(),
  group: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  inputModalities: z.array(inputModalitySchema).optional(),
  thinkingToggle: z.boolean().optional(),
  sampling: samplingSchema.optional(),
  fit: z.enum(LOCAL_CHAT_MODEL_FITS).nullable(),
  priority: z.number().finite().optional(),
  contextSize: z.number().int().positive().optional(),
  reason: localizedTextSchema.optional(),
  tunedFor: z.enum(LOCAL_MODEL_HARDWARE_VENDORS).nullable().optional(),
  engine: cloudModelEngineSchema.optional(),
  files: z.array(cloudModelFileSchema).optional()
})

const storedCacheSchema = z.object({
  schemaVersion: z.literal(CLOUD_CACHE_SCHEMA_VERSION),
  fetchedAt: z.number().nonnegative(),
  etag: z.string().min(1).optional(),
  version: z.string().min(1),
  models: z.array(storedEntrySchema),
  retainedModels: z.array(storedEntrySchema).optional().default([]),
  officialProfiles: z.array(officialProfileSchema)
})

type StoredCloudCatalogCache = z.infer<typeof storedCacheSchema>

function normalizeModelEntry(raw: z.infer<typeof rawCloudModelSchema>): CloudCatalogModelEntry {
  const rec = raw.recommendation ?? undefined
  const display = raw.display
  const llm = raw.llm
  const name = raw.name ?? display?.name
  const summary = raw.summary ?? display?.summary
  const vendor = raw.vendor ?? display?.vendor
  const quant = raw.quant ?? display?.quant
  const repoLinks = raw.repoLinks ?? display?.repoLinks
  const group = raw.group ?? llm?.group
  const contextWindow = raw.contextWindow ?? llm?.contextWindow
  const inputModalities = raw.inputModalities ?? llm?.inputModalities
  const thinkingToggle = raw.thinkingToggle ?? llm?.thinkingToggle
  const sampling = raw.sampling ?? llm?.sampling
  const contextSize = raw.contextSize ?? rec?.suggestedContextSize ?? rec?.contextSize ?? llm?.defaultContextSize

  return {
    id: raw.id,
    ...(raw.capability !== undefined && { capability: raw.capability }),
    ...(name !== undefined && { name }),
    ...(summary !== undefined && { summary }),
    ...(vendor !== undefined && { vendor }),
    ...(quant !== undefined && { quant }),
    ...(repoLinks !== undefined && { repoLinks }),
    ...(group !== undefined && { group }),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(inputModalities !== undefined && { inputModalities }),
    ...(thinkingToggle !== undefined && { thinkingToggle }),
    ...(sampling !== undefined && { sampling }),
    fit: raw.fit ?? rec?.fit ?? null,
    ...(raw.priority !== undefined
      ? { priority: raw.priority }
      : rec?.priority !== undefined && { priority: rec.priority }),
    ...(contextSize !== undefined && { contextSize }),
    ...(raw.reason !== undefined ? { reason: raw.reason } : rec?.reason !== undefined && { reason: rec.reason }),
    ...(raw.tunedFor !== undefined && { tunedFor: raw.tunedFor }),
    ...(raw.engine !== undefined && { engine: raw.engine }),
    ...(raw.files !== undefined && { files: raw.files })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeRelativeFilePath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\')) return false
  return !relPath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
}

function extractPlainName(text: CloudLocalizedText | undefined, fallback: string): string {
  if (typeof text === 'string') return text.trim() || fallback
  if (!text) return fallback
  return (text['en-US'] ?? text['zh-CN'] ?? Object.values(text)[0] ?? fallback).trim() || fallback
}

/**
 * Materializes a dynamic cloud-delivered GGUF chat model into a runnable local bundle, DB row template,
 * and renderer display card. Built-in IDs return null because they update overrides on static bundles instead.
 */
export function materializeDynamicChatModel(entry: CloudCatalogModelEntry): DynamicCloudModelRecord | null {
  if (BUILTIN_BUNDLE_ID_SET.has(entry.id) || entry.capability !== 'llm') return null
  if (!isValidLocalModelBundleId(entry.id) || !entry.files?.length) return null

  const mappedFiles: BundleFile[] = []
  const seenRelPaths = new Set<string>()
  let weightIndex = 0

  for (const rawFile of entry.files) {
    if (!isSafeRelativeFilePath(rawFile.relPath)) return null
    const relPathKey = rawFile.relPath.toLowerCase()
    if (seenRelPaths.has(relPathKey)) return null
    seenRelPaths.add(relPathKey)

    const sha256 = rawFile.sha256?.trim().toLowerCase()
    const sizeBytes = rawFile.sizeBytes
    if (
      !sha256 ||
      !VALID_SHA256_RE.test(sha256) ||
      typeof sizeBytes !== 'number' ||
      !Number.isFinite(sizeBytes) ||
      sizeBytes <= 0
    )
      return null

    const validSources: BundleFileSource[] = []
    for (const src of rawFile.sources ?? []) {
      if (!SUPPORTED_SOURCES.has(src.source as ModelSourceId)) continue
      validSources.push({
        source: src.source as ModelSourceId,
        repo: src.repo,
        revision: src.revision?.trim() || 'main',
        remoteFile: src.remoteFile?.trim() || rawFile.relPath
      })
    }
    if (validSources.length === 0) return null

    const isProjector = rawFile.key === 'projector' || /mmproj/i.test(rawFile.relPath)
    const key = isProjector ? 'projector' : weightIndex === 0 ? 'weights' : `weights-${weightIndex + 1}`
    if (!isProjector) weightIndex += 1

    const [firstSource, ...restSources] = validSources
    mappedFiles.push({
      key,
      relPath: rawFile.relPath,
      sha256,
      minBytes: sizeBytes,
      sizeBytes,
      weight: Math.max(1, Math.ceil(sizeBytes / 1_000_000)),
      sources: [firstSource, ...restSources]
    })
  }

  if (weightIndex === 0 || mappedFiles.length === 0) return null

  const hasProjector = mappedFiles.some((file) => file.key === 'projector')
  // node-llama-cpp 3.22.1 lacks minicpm5_moe; route through llama-server even on lagging mirrors.
  const useLlamaServer = hasProjector || entry.engine === 'llama-server' || /^minicpm5-/i.test(entry.id)
  const contextWindow = entry.contextWindow ?? Math.max(entry.contextSize ?? 65_536, 32_768)
  const maxContextSize = Math.min(entry.contextSize ?? 32_768, contextWindow)
  const inputModalities = entry.inputModalities?.length
    ? entry.inputModalities
    : hasProjector
      ? (['text', 'image'] as const)
      : (['text'] as const)
  const repoLinks = entry.repoLinks?.length
    ? entry.repoLinks
    : [
        ...new Set(
          mappedFiles.flatMap((file) => ('sources' in file && file.sources ? file.sources.map((s) => s.repo) : []))
        )
      ]

  const bundle: ModelBundle = {
    id: entry.id,
    capability: 'llm',
    installDirKey: 'feature.llm.cloud_models',
    rootSubdir: entry.id,
    requires: hasProjector ? ['llama-server', 'ffmpeg'] : useLlamaServer ? ['llama-server'] : ['node-llama-cpp'],
    ...(entry.tunedFor && { tunedFor: entry.tunedFor }),
    runtime: {
      chat: {
        maxContextSize,
        sampling: {
          temperature: entry.sampling?.temperature ?? 0.7,
          topP: entry.sampling?.topP ?? 0.9,
          topK: entry.sampling?.topK ?? 40,
          presencePenalty: entry.sampling?.presencePenalty ?? 0
        }
      }
    },
    files: mappedFiles
  }

  const llmModel: LocalLlmModel = {
    bundleId: entry.id,
    name: extractPlainName(entry.name, entry.id),
    group: entry.group ?? entry.vendor ?? 'Local',
    contextWindow,
    inputModalities,
    ...(entry.thinkingToggle && { thinkingToggle: entry.thinkingToggle })
  }

  const display: DynamicCloudDisplay = {
    ...(entry.name !== undefined && { name: entry.name }),
    ...(entry.summary !== undefined && { summary: entry.summary }),
    ...(entry.vendor !== undefined && { vendor: entry.vendor }),
    ...(entry.quant !== undefined && { quant: entry.quant }),
    ...(repoLinks.length > 0 && { repoLinks })
  }

  return { id: entry.id, bundle, llmModel, display }
}

/**
 * Parses either a direct `{ version, models }` payload or a `{ code: 0, data }` envelope.
 * Unknown or malformed individual model entries are skipped so forward changes stay safe.
 */
export function parseCloudCatalogResponse(raw: unknown): CloudCatalogSnapshot | null {
  let payload: unknown = raw
  if (isRecord(raw) && typeof raw.code === 'number') {
    if (raw.code !== 0) return null
    payload = raw.data
  }
  if (!isRecord(payload)) return null

  const version =
    typeof payload.version === 'string' && payload.version.trim()
      ? payload.version.trim()
      : typeof payload.catalogVersion === 'string' && payload.catalogVersion.trim()
        ? payload.catalogVersion.trim()
        : null
  if (!version || !Array.isArray(payload.models)) return null

  const models: CloudCatalogModelEntry[] = []
  for (const item of payload.models) {
    const parsed = rawCloudModelSchema.safeParse(item)
    if (!parsed.success) {
      logger.warn('Skipping malformed cloud local-model catalog entry', { error: parsed.error.message })
      continue
    }
    models.push(normalizeModelEntry(parsed.data))
  }
  const officialProfiles: CloudOfficialProfile[] = []
  if (Array.isArray(payload.officialProfiles)) {
    for (const item of payload.officialProfiles) {
      const parsed = officialProfileSchema.safeParse(item)
      if (!parsed.success) {
        logger.warn('Skipping malformed official profile entry', { error: parsed.error.message })
        continue
      }
      officialProfiles.push(parsed.data)
    }
  }

  return { version, models, officialProfiles }
}

const GIB = 1024 ** 3

function matchesPattern(value: string | null, pattern: string): boolean {
  if (!value) return false
  try {
    return new RegExp(pattern, 'i').test(value)
  } catch (error) {
    logger.warn('Ignoring invalid official profile match regex', { pattern, error: String(error) })
    return false
  }
}

const DISCRETE_GPU_RE = /\b(nvidia|geforce|rtx|gtx|quadro|tesla|arc|rx\s*\d)/i

function matchesGpuPattern(host: CloudCatalogHostInfo, pattern: string): boolean {
  if (matchesPattern(host.gpu, pattern)) return true
  if (host.gpu && DISCRETE_GPU_RE.test(host.gpu)) return false
  return matchesPattern(host.cpu, pattern)
}

function safeUserAgent(): string {
  try {
    return generateUserAgent()
  } catch {
    return 'CherryStudio'
  }
}

export function matchOfficialProfile(
  host: CloudCatalogHostInfo,
  profiles: readonly CloudOfficialProfile[]
): CloudOfficialProfile | null {
  const ramGB = host.ramBytes / GIB
  const vramGB = host.vramBytes != null ? host.vramBytes / GIB : null

  for (const profile of profiles) {
    const { match } = profile
    if (match.platform !== undefined && match.platform !== host.platform) continue
    if (match.arch !== undefined && match.arch !== host.arch) continue
    if (match.cpuPattern !== undefined && !matchesPattern(host.cpu, match.cpuPattern)) continue
    if (match.gpuPattern !== undefined && !matchesGpuPattern(host, match.gpuPattern)) continue
    if (match.minRamGB !== undefined && ramGB < match.minRamGB) continue
    if (match.maxRamGB !== undefined && ramGB > match.maxRamGB) continue
    if (match.minVramGB !== undefined && (vramGB === null || vramGB < match.minVramGB)) continue
    if (match.maxVramGB !== undefined && (vramGB === null || vramGB > match.maxVramGB)) continue
    return profile
  }
  return null
}

export function resolveEffectiveChatFit(params: {
  cloudFit: LocalChatModelFit | null | undefined
  localFit: LocalChatModelFit
  weightBytes: number | undefined
  totalMemoryPoolBytes: number
}): { fit: LocalChatModelFit; fitSource: 'cloud' | 'local' } {
  const { cloudFit, localFit, weightBytes, totalMemoryPoolBytes } = params
  if (cloudFit != null) {
    // Physical OOM guard: never mark a model runnable when raw weights alone fill the entire machine pool.
    if (weightBytes !== undefined && totalMemoryPoolBytes > 0 && weightBytes >= totalMemoryPoolBytes) {
      return { fit: 'not_recommended', fitSource: 'cloud' }
    }
    return { fit: cloudFit, fitSource: 'cloud' }
  }
  return { fit: localFit, fitSource: 'local' }
}

export interface LocalModelCloudCatalogOptions {
  getCachePath?: () => string
  getEndpointUrl?: () => string | Promise<string>
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>
  hasLocalFiles?: (bundle: ModelBundle) => boolean
  ttlMs?: number
  timeoutMs?: number
  now?: () => number
}

function defaultHasLocalFiles(bundle: ModelBundle): boolean {
  if (!bundle.rootSubdir) return false
  try {
    return existsSync(path.join(application.getPath(bundle.installDirKey), bundle.rootSubdir))
  } catch {
    return false
  }
}

export class LocalModelCloudCatalog {
  private readonly getCachePath: () => string
  private readonly getEndpointUrl: () => string | Promise<string>
  private readonly fetchFn: (input: string, init?: RequestInit) => Promise<Response>
  private readonly hasLocalFiles: (bundle: ModelBundle) => boolean
  private readonly ttlMs: number
  private readonly timeoutMs: number
  private readonly now: () => number

  private loaded = false
  private cachedSnapshot: StoredCloudCatalogCache | null = null
  private dynamicById = new Map<string, DynamicCloudModelRecord>()
  private lastHost: CloudCatalogHostInfo | null = null
  private lastResolvedOverrides: Map<string, CloudCatalogModelEntry> | null = null
  private contentRevision = 0
  private inflight: Promise<boolean> | undefined

  /** Monotonic per-process counter incremented only when fetched catalog content changes. */
  getContentRevision(): number {
    return this.contentRevision
  }

  constructor(options: LocalModelCloudCatalogOptions = {}) {
    this.getCachePath = options.getCachePath ?? (() => application.getPath('feature.local_model.cloud_catalog_file'))
    this.getEndpointUrl = options.getEndpointUrl ?? resolveCloudCatalogUrl
    this.fetchFn = options.fetchFn ?? ((input, init) => net.fetch(input, init))
    this.hasLocalFiles = options.hasLocalFiles ?? defaultHasLocalFiles
    this.ttlMs = options.ttlMs ?? DEFAULT_CLOUD_CATALOG_TTL_MS
    this.timeoutMs = options.timeoutMs ?? CLOUD_CATALOG_FETCH_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Sets the host profile baseline so context overrides resolve even before Settings opens. */
  setHostInfo(host: CloudCatalogHostInfo): void {
    this.lastHost = host
    this.lastResolvedOverrides = null
  }

  /** Returns cached cloud overrides merged with any locally matched official profile, without network blocking. */
  getCachedOverrides(host: CloudCatalogHostInfo): ReadonlyMap<string, CloudCatalogModelEntry> {
    this.lastHost = host
    const { overrides } = this.resolveForHost(host)
    this.lastResolvedOverrides = overrides
    return overrides
  }

  /** Returns the cached cloud entry for one model, resolving against the active host profile when known. */
  getCachedEntry(id: string): CloudCatalogModelEntry | undefined {
    const snapshot = this.ensureLoaded()
    if (!snapshot) return undefined
    if (!this.lastResolvedOverrides && this.lastHost) {
      this.lastResolvedOverrides = this.resolveForHost(this.lastHost).overrides
    }
    const resolved = this.lastResolvedOverrides?.get(id)
    if (resolved) return resolved
    return snapshot.models.find((entry) => entry.id === id) ?? snapshot.retainedModels.find((entry) => entry.id === id)
  }

  /** Removes a withdrawn dynamic model from retained storage once its local files have been deleted. */
  pruneRetainedModel(id: string): void {
    const snapshot = this.ensureLoaded()
    if (!snapshot || !snapshot.retainedModels.some((entry) => entry.id === id)) return
    const nextRetained = snapshot.retainedModels.filter((entry) => entry.id !== id)
    const nextSnapshot: StoredCloudCatalogCache = { ...snapshot, retainedModels: nextRetained }
    this.cachedSnapshot = nextSnapshot
    this.lastResolvedOverrides = null
    if (!snapshot.models.some((entry) => entry.id === id)) {
      this.dynamicById.delete(id)
    }
    void this.persistAtomic(nextSnapshot).catch((error) => {
      logger.warn('Failed to prune retained cloud local-model entry', { id, error: String(error) })
    })
  }

  /** Returns materialized dynamic GGUF models; when host is provided, scopes to active/profile-matched entries. */
  getDynamicModels(host?: CloudCatalogHostInfo): DynamicCloudModelRecord[] {
    const snapshot = this.ensureLoaded()
    if (!snapshot) return []
    if (!host) {
      return [...this.dynamicById.values()]
    }
    const { activeDynamicIds } = this.resolveForHost(host)
    return [...activeDynamicIds]
      .map((id) => this.dynamicById.get(id))
      .filter((item): item is DynamicCloudModelRecord => item !== undefined)
  }

  getDynamicBundle(id: BuiltinLocalModelBundleId | string): ModelBundle | undefined {
    this.ensureLoaded()
    return this.dynamicById.get(id)?.bundle
  }

  getDynamicLlmModel(id: string): LocalLlmModel | undefined {
    this.ensureLoaded()
    return this.dynamicById.get(id)?.llmModel
  }

  /** Refreshes the static remote catalog into the local disk cache when TTL has expired (with ETag/304 support). */
  async maybeRefresh(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false

    const snapshot = this.ensureLoaded()
    if (snapshot && this.now() - snapshot.fetchedAt < this.ttlMs) {
      return false
    }

    if (this.inflight) {
      return this.inflight
    }

    const promise = (async () => {
      const url = (await this.getEndpointUrl()).trim()
      if (!url || signal?.aborted) return false
      return this.fetchAndPersist(url, snapshot, signal)
    })().finally(() => {
      if (this.inflight === promise) this.inflight = undefined
    })
    this.inflight = promise
    return promise
  }

  private ensureLoaded(): StoredCloudCatalogCache | null {
    if (this.loaded) return this.cachedSnapshot
    this.loaded = true
    try {
      const raw = readFileSync(this.getCachePath(), 'utf8')
      const parsed = storedCacheSchema.safeParse(JSON.parse(raw))
      this.applySnapshot(parsed.success ? parsed.data : null)
    } catch {
      this.applySnapshot(null)
    }
    return this.cachedSnapshot
  }

  private applySnapshot(snapshot: StoredCloudCatalogCache | null): void {
    this.cachedSnapshot = snapshot
    this.lastResolvedOverrides = null
    const next = new Map<string, DynamicCloudModelRecord>()
    for (const entry of snapshot?.retainedModels ?? []) {
      const record = materializeDynamicChatModel(entry)
      if (record) next.set(record.id, record)
    }
    for (const entry of snapshot?.models ?? []) {
      const record = materializeDynamicChatModel(entry)
      if (record) next.set(record.id, record)
    }
    this.dynamicById = next
  }

  private resolveForHost(host: CloudCatalogHostInfo): {
    overrides: Map<string, CloudCatalogModelEntry>
    activeDynamicIds: Set<string>
  } {
    const snapshot = this.ensureLoaded()
    const overrides = new Map<string, CloudCatalogModelEntry>()
    const activeDynamicIds = new Set<string>()
    if (!snapshot) return { overrides, activeDynamicIds }

    const hasProfiles = snapshot.officialProfiles.length > 0
    for (const entry of snapshot.retainedModels) {
      overrides.set(entry.id, entry)
    }
    for (const entry of snapshot.models) {
      overrides.set(entry.id, entry)
      if (this.dynamicById.has(entry.id) && (!hasProfiles || entry.fit != null || entry.priority !== undefined)) {
        activeDynamicIds.add(entry.id)
      }
    }

    const matchedProfile = hasProfiles ? matchOfficialProfile(host, snapshot.officialProfiles) : null
    if (matchedProfile) {
      for (const profileModel of matchedProfile.models) {
        const base = overrides.get(profileModel.id)
        const merged: CloudCatalogModelEntry = {
          ...(base ?? { id: profileModel.id, fit: null }),
          fit: profileModel.fit ?? base?.fit ?? 'recommended',
          ...(profileModel.priority !== undefined && { priority: profileModel.priority }),
          ...(profileModel.contextSize !== undefined && { contextSize: profileModel.contextSize }),
          ...(profileModel.reason !== undefined && { reason: profileModel.reason })
        }
        overrides.set(profileModel.id, merged)
        if (this.dynamicById.has(profileModel.id)) {
          activeDynamicIds.add(profileModel.id)
        }
      }
    }

    return { overrides, activeDynamicIds }
  }

  private async persistAtomic(stored: StoredCloudCatalogCache): Promise<void> {
    const cachePath = this.getCachePath()
    await mkdir(path.dirname(cachePath), { recursive: true })
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`
    try {
      await writeFile(tmpPath, JSON.stringify(stored, null, 2), 'utf8')
      await rename(tmpPath, cachePath)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {})
      throw error
    }
  }

  private async fetchAndPersist(
    url: string,
    existingSnapshot: StoredCloudCatalogCache | null,
    callerSignal?: AbortSignal
  ): Promise<boolean> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const requestSignal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal
    const headers: Record<string, string> = {
      'User-Agent': safeUserAgent(),
      'Cache-Control': 'no-cache',
      Accept: 'application/json'
    }
    if (existingSnapshot?.etag) {
      headers['If-None-Match'] = existingSnapshot.etag
    }

    let rawJson: unknown
    let nextEtag: string | undefined
    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers,
        signal: requestSignal
      })
      nextEtag = response.headers.get('etag')?.trim() || undefined

      if (response.status === 304 && existingSnapshot) {
        if (callerSignal?.aborted) return false
        const refreshed: StoredCloudCatalogCache = {
          ...existingSnapshot,
          fetchedAt: this.now(),
          ...(nextEtag ? { etag: nextEtag } : existingSnapshot.etag ? { etag: existingSnapshot.etag } : {})
        }
        try {
          await this.persistAtomic(refreshed)
          this.cachedSnapshot = refreshed
          this.loaded = true
          return true
        } catch (error) {
          logger.warn('Failed to update cloud local-model catalog TTL after 304', { error: String(error) })
          return false
        }
      }

      if (!response.ok) {
        logger.warn('Cloud local-model catalog request failed', { status: response.status })
        return false
      }
      rawJson = await response.json()
    } catch (error) {
      if (!callerSignal?.aborted) {
        logger.warn('Failed to fetch cloud local-model catalog', { error: String(error) })
      }
      return false
    } finally {
      clearTimeout(timer)
    }

    if (callerSignal?.aborted) return false

    const parsed = parseCloudCatalogResponse(rawJson)
    if (!parsed) {
      logger.warn('Cloud local-model catalog returned an invalid payload')
      return false
    }

    const activeIds = new Set(parsed.models.map((m) => m.id))
    const retainedModels: CloudCatalogModelEntry[] = []
    const seenRetained = new Set<string>()
    for (const prev of [...(existingSnapshot?.models ?? []), ...(existingSnapshot?.retainedModels ?? [])]) {
      if (activeIds.has(prev.id) || seenRetained.has(prev.id)) continue
      const record = materializeDynamicChatModel(prev)
      if (!record) continue
      if (this.hasLocalFiles(record.bundle)) {
        seenRetained.add(prev.id)
        retainedModels.push(prev)
      }
    }

    const stored: StoredCloudCatalogCache = {
      schemaVersion: CLOUD_CACHE_SCHEMA_VERSION,
      fetchedAt: this.now(),
      ...(nextEtag && { etag: nextEtag }),
      version: parsed.version,
      models: parsed.models,
      retainedModels,
      officialProfiles: parsed.officialProfiles
    }

    try {
      await this.persistAtomic(stored)
      const changed =
        !existingSnapshot ||
        existingSnapshot.version !== stored.version ||
        JSON.stringify(existingSnapshot.models) !== JSON.stringify(stored.models) ||
        JSON.stringify(existingSnapshot.officialProfiles) !== JSON.stringify(stored.officialProfiles)
      this.applySnapshot(stored)
      this.loaded = true
      if (changed) {
        this.contentRevision += 1
      }
      return true
    } catch (error) {
      logger.warn('Failed to persist cloud local-model catalog cache', { error: String(error) })
      return false
    }
  }
}

export const localModelCloudCatalog = new LocalModelCloudCatalog()
