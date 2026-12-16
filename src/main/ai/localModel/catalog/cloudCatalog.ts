import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { net } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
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

/** Configure this constant when the backend endpoint is deployed, or override via CHERRY_LOCAL_MODEL_CATALOG_URL. */
export const DEFAULT_CLOUD_CATALOG_URL = ''
export const DEFAULT_CLOUD_CATALOG_TTL_MS = 6 * 60 * 60 * 1000
export const CLOUD_CATALOG_FETCH_TIMEOUT_MS = 4000

const CLOUD_CACHE_SCHEMA_VERSION = 1
const BUILTIN_BUNDLE_ID_SET = new Set<string>(LOCAL_MODEL_BUNDLE_IDS)
const SUPPORTED_SOURCES = new Set<ModelSourceId>(['huggingface', 'hf-mirror', 'modelscope'])

export function resolveCloudCatalogUrl(): string {
  return process.env.CHERRY_LOCAL_MODEL_CATALOG_URL?.trim() || DEFAULT_CLOUD_CATALOG_URL
}

/** Flat 7-field hardware request contract sent to the cloud catalog endpoint. */
export const cloudCatalogRequestSchema = z.object({
  appVersion: z.string(),
  platform: z.string(),
  arch: z.string(),
  cpu: z.string(),
  gpu: z.string().nullable(),
  ramBytes: z.number().nonnegative(),
  vramBytes: z.number().nonnegative().nullable()
})

export type CloudCatalogRequest = z.infer<typeof cloudCatalogRequestSchema>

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
  files?: CloudCatalogModelFile[]
}

export interface CloudCatalogSnapshot {
  version: string
  models: CloudCatalogModelEntry[]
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
  files: z.array(cloudModelFileSchema).optional()
})

const storedCacheSchema = z.object({
  schemaVersion: z.literal(CLOUD_CACHE_SCHEMA_VERSION),
  hostFingerprint: z.string().min(1),
  fetchedAt: z.number().nonnegative(),
  version: z.string().min(1),
  models: z.array(storedEntrySchema)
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
  let weightIndex = 0

  for (const rawFile of entry.files) {
    if (!isSafeRelativeFilePath(rawFile.relPath)) return null
    const sha256 = rawFile.sha256?.trim()
    const sizeBytes = rawFile.sizeBytes
    if (!sha256 || typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return null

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
    requires: hasProjector ? ['llama-server', 'ffmpeg'] : ['node-llama-cpp'],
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
  return { version, models }
}

export function computeHostFingerprint(request: CloudCatalogRequest): string {
  const canonical = JSON.stringify([
    request.appVersion,
    request.platform,
    request.arch,
    request.cpu,
    request.gpu,
    request.ramBytes,
    request.vramBytes
  ])
  return createHash('sha256').update(canonical).digest('hex')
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
  getEndpointUrl?: () => string
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>
  ttlMs?: number
  timeoutMs?: number
  now?: () => number
}

export class LocalModelCloudCatalog {
  private readonly getCachePath: () => string
  private readonly getEndpointUrl: () => string
  private readonly fetchFn: (input: string, init?: RequestInit) => Promise<Response>
  private readonly ttlMs: number
  private readonly timeoutMs: number
  private readonly now: () => number

  private loaded = false
  private cachedSnapshot: StoredCloudCatalogCache | null = null
  private dynamicById = new Map<string, DynamicCloudModelRecord>()
  private inflight: { fingerprint: string; promise: Promise<boolean> } | undefined

  constructor(options: LocalModelCloudCatalogOptions = {}) {
    this.getCachePath = options.getCachePath ?? (() => application.getPath('feature.local_model.cloud_catalog_file'))
    this.getEndpointUrl = options.getEndpointUrl ?? resolveCloudCatalogUrl
    this.fetchFn = options.fetchFn ?? ((input, init) => net.fetch(input, init))
    this.ttlMs = options.ttlMs ?? DEFAULT_CLOUD_CATALOG_TTL_MS
    this.timeoutMs = options.timeoutMs ?? CLOUD_CATALOG_FETCH_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Returns cached cloud overrides matching this host fingerprint without blocking on the network. */
  getCachedOverrides(request: CloudCatalogRequest): ReadonlyMap<string, CloudCatalogModelEntry> {
    const snapshot = this.ensureLoaded()
    if (!snapshot || snapshot.hostFingerprint !== computeHostFingerprint(request)) {
      return new Map()
    }
    return new Map(snapshot.models.map((entry) => [entry.id, entry]))
  }

  /** Returns the cached cloud entry for one model from the active snapshot, if any. */
  getCachedEntry(id: string): CloudCatalogModelEntry | undefined {
    const snapshot = this.ensureLoaded()
    return snapshot?.models.find((entry) => entry.id === id)
  }

  /** Returns materialized dynamic GGUF models; when request is provided, scopes to the matching host fingerprint. */
  getDynamicModels(request?: CloudCatalogRequest): DynamicCloudModelRecord[] {
    const snapshot = this.ensureLoaded()
    if (!snapshot) return []
    if (request && snapshot.hostFingerprint !== computeHostFingerprint(request)) {
      return []
    }
    return [...this.dynamicById.values()]
  }

  getDynamicBundle(id: BuiltinLocalModelBundleId | string): ModelBundle | undefined {
    this.ensureLoaded()
    return this.dynamicById.get(id)?.bundle
  }

  getDynamicLlmModel(id: string): LocalLlmModel | undefined {
    this.ensureLoaded()
    return this.dynamicById.get(id)?.llmModel
  }

  /** Refreshes the local disk cache in the background when TTL has expired or hardware changed. */
  async maybeRefresh(request: CloudCatalogRequest): Promise<boolean> {
    const url = this.getEndpointUrl().trim()
    if (!url) return false

    const fingerprint = computeHostFingerprint(request)
    const snapshot = this.ensureLoaded()
    if (snapshot && snapshot.hostFingerprint === fingerprint && this.now() - snapshot.fetchedAt < this.ttlMs) {
      return false
    }

    if (this.inflight && this.inflight.fingerprint === fingerprint) {
      return this.inflight.promise
    }

    const promise = this.fetchAndPersist(url, request, fingerprint).finally(() => {
      if (this.inflight?.promise === promise) this.inflight = undefined
    })
    this.inflight = { fingerprint, promise }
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
    const next = new Map<string, DynamicCloudModelRecord>()
    for (const entry of snapshot?.models ?? []) {
      const record = materializeDynamicChatModel(entry)
      if (record) next.set(record.id, record)
    }
    this.dynamicById = next
  }

  private async fetchAndPersist(url: string, request: CloudCatalogRequest, fingerprint: string): Promise<boolean> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let rawJson: unknown
    try {
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cloudCatalogRequestSchema.parse(request)),
        signal: controller.signal
      })
      if (!response.ok) {
        logger.warn('Cloud local-model catalog request failed', { status: response.status })
        return false
      }
      rawJson = await response.json()
    } catch (error) {
      logger.warn('Failed to fetch cloud local-model catalog', { error: String(error) })
      return false
    } finally {
      clearTimeout(timer)
    }

    const parsed = parseCloudCatalogResponse(rawJson)
    if (!parsed) {
      logger.warn('Cloud local-model catalog returned an invalid payload')
      return false
    }

    const stored: StoredCloudCatalogCache = {
      schemaVersion: CLOUD_CACHE_SCHEMA_VERSION,
      hostFingerprint: fingerprint,
      fetchedAt: this.now(),
      version: parsed.version,
      models: parsed.models
    }

    try {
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
      this.applySnapshot(stored)
      this.loaded = true
      return true
    } catch (error) {
      logger.warn('Failed to persist cloud local-model catalog cache', { error: String(error) })
      return false
    }
  }
}

export const localModelCloudCatalog = new LocalModelCloudCatalog()
