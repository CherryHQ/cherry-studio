import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { net } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import type { LocalChatModelFit, LocalModelCapability, LocalModelHardwareVendor } from '@shared/data/presets/localModel'
import {
  LOCAL_CHAT_MODEL_FITS,
  LOCAL_MODEL_CAPABILITIES,
  LOCAL_MODEL_HARDWARE_VENDORS
} from '@shared/data/presets/localModel'

const logger = loggerService.withContext('LocalModelCloudCatalog')

/** Configure this constant when the backend endpoint is deployed, or override via CHERRY_LOCAL_MODEL_CATALOG_URL. */
export const DEFAULT_CLOUD_CATALOG_URL = ''
export const DEFAULT_CLOUD_CATALOG_TTL_MS = 6 * 60 * 60 * 1000
export const CLOUD_CATALOG_FETCH_TIMEOUT_MS = 4000

const CLOUD_CACHE_SCHEMA_VERSION = 1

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

const rawCloudModelSchema = z.object({
  id: z.string().min(1),
  capability: z.enum(LOCAL_MODEL_CAPABILITIES).optional(),
  name: localizedTextSchema.optional(),
  summary: localizedTextSchema.optional(),
  fit: z.enum(LOCAL_CHAT_MODEL_FITS).nullable().optional(),
  priority: z.number().finite().optional(),
  contextSize: z.number().int().positive().optional(),
  reason: localizedTextSchema.optional(),
  tunedFor: z.enum(LOCAL_MODEL_HARDWARE_VENDORS).nullable().optional(),
  files: z.array(cloudModelFileSchema).optional(),
  recommendation: recommendationBlockSchema.nullable().optional()
})

export type CloudCatalogModelFile = z.infer<typeof cloudModelFileSchema>
export type CloudLocalizedText = z.infer<typeof localizedTextSchema>

export interface CloudCatalogModelEntry {
  id: string
  capability?: LocalModelCapability
  name?: CloudLocalizedText
  summary?: CloudLocalizedText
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

const storedEntrySchema = z.object({
  id: z.string().min(1),
  capability: z.enum(LOCAL_MODEL_CAPABILITIES).optional(),
  name: localizedTextSchema.optional(),
  summary: localizedTextSchema.optional(),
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
  return {
    id: raw.id,
    ...(raw.capability !== undefined && { capability: raw.capability }),
    ...(raw.name !== undefined && { name: raw.name }),
    ...(raw.summary !== undefined && { summary: raw.summary }),
    fit: raw.fit ?? rec?.fit ?? null,
    ...(raw.priority !== undefined
      ? { priority: raw.priority }
      : rec?.priority !== undefined && { priority: rec.priority }),
    ...(raw.contextSize !== undefined
      ? { contextSize: raw.contextSize }
      : (rec?.suggestedContextSize ?? rec?.contextSize) !== undefined && {
          contextSize: rec?.suggestedContextSize ?? rec?.contextSize
        }),
    ...(raw.reason !== undefined ? { reason: raw.reason } : rec?.reason !== undefined && { reason: rec.reason }),
    ...(raw.tunedFor !== undefined && { tunedFor: raw.tunedFor }),
    ...(raw.files !== undefined && { files: raw.files })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
      this.cachedSnapshot = parsed.success ? parsed.data : null
    } catch {
      this.cachedSnapshot = null
    }
    return this.cachedSnapshot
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
      this.cachedSnapshot = stored
      this.loaded = true
      return true
    } catch (error) {
      logger.warn('Failed to persist cloud local-model catalog cache', { error: String(error) })
      return false
    }
  }
}

export const localModelCloudCatalog = new LocalModelCloudCatalog()
