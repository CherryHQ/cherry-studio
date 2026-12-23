/**
 * Shared runtime-agnostic outbound media compaction, dual-watermark budgeting, and deterministic
 * placeholder formatting. Used directly by:
 *   - `pi-durable` (`GenerationTask` hooks + `ContextEdit`),
 *   - AI SDK Chat (`AiService`), and
 *   - `apiGateway` (`imageHistoryBudget.ts`, stateless body-limit safety net for external CLIs).
 */

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { ModelMessage, UIMessage } from 'ai'

import { application } from '@application'
import { compactHistoricalImage, fitImageToWireBudget, reencodeImageSameDimensions } from '@main/utils/image'
import { PRESERVE_IMAGE_GEOMETRY_OPTION } from '@shared/ai/toolMediaRef'
import type { Provider } from '@shared/data/types/provider'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { parseDataUrl } from '@shared/utils/dataUrl'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

const KiB = 1024
const MiB = 1024 * KiB

/** Default request body limit assumed for upstreams without a smaller declared ceiling (Cherry Cloud's). */
export const DEFAULT_UPSTREAM_BODY_LIMIT = 32 * MiB
export const RADEON_CLOUD_BODY_LIMIT = 5 * MiB

/** Wire bytes (base64 data URL length) above which historical images are deterministically downscaled. */
export const HISTORICAL_IMAGE_COMPACT_THRESHOLD = 256 * KiB
export const HISTORICAL_IMAGE_MAX_EDGE = 1568
export const HISTORICAL_IMAGE_TARGET_WIRE_BYTES = 384 * KiB

const VARIANT_MEMORY_CACHE_SIZE = 64
const VARIANT_DISK_CACHE_MAX_FILES = 128

export type OutboundImageVariantMode = 'current-turn' | 'historical'

export interface OutboundMediaBudget {
  highBytes: number
  targetBytes: number
  stepBytes: number
  highImages: number
  targetImages: number
  stepImages: number
}

interface VariantCacheEntry {
  mimeType: string
  base64: string
}

/** Deterministic in-memory LRU keyed by `${sha256(base64)}:${variantProfile}`; `null` means compression did not help. */
const variantMemoryCache = new Map<string, VariantCacheEntry | null>()

export function clearOutboundMediaVariantCacheForTest(): void {
  variantMemoryCache.clear()
}

export function declaredUpstreamBodyLimit(provider: Pick<Provider, 'id' | 'presetProviderId'>): number | undefined {
  return matchesPreset(provider, SystemProviderIds['radeon-cloud']) ? RADEON_CLOUD_BODY_LIMIT : undefined
}

export function upstreamBodyLimit(provider: Pick<Provider, 'id' | 'presetProviderId'>): number {
  return declaredUpstreamBodyLimit(provider) ?? DEFAULT_UPSTREAM_BODY_LIMIT
}

/** Safe wire-payload ceiling inside `bodyLimit`, reserving room for JSON framing, system prompt, and tools. */
export function hardOutboundPayloadCapFor(bodyLimit: number): number {
  const reserve = Math.min(512 * KiB, Math.floor(bodyLimit * 0.12))
  return Math.max(0, bodyLimit - reserve)
}

export function currentTurnMaxImageBytesFor(bodyLimit: number): number {
  return Math.min(1.5 * MiB, bodyLimit / 8)
}

export function outboundMediaBudgetFor(bodyLimit: number, model?: { id?: string; name?: string }): OutboundMediaBudget {
  const bytes =
    bodyLimit <= RADEON_CLOUD_BODY_LIMIT
      ? { highBytes: 3 * MiB, targetBytes: 1.5 * MiB, stepBytes: 768 * KiB }
      : {
          highBytes: (bodyLimit * 3) / 8,
          targetBytes: (bodyLimit * 3) / 16,
          stepBytes: (bodyLimit * 3) / 32
        }

  const modelIdentifier = `${model?.id ?? ''} ${model?.name ?? ''}`
  const isSmallImageCountModel = /\b(mistral|pixtral)\b/i.test(modelIdentifier)
  const images = isSmallImageCountModel
    ? { highImages: 8, targetImages: 4, stepImages: 2 }
    : { highImages: 20, targetImages: 10, stepImages: 5 }

  return { ...bytes, ...images }
}

export interface PrunableMediaTotals {
  bytes: number
  images: number
}

export function computeBudgetOmissionTargets(
  totalBytes: number,
  totalImages: number,
  budget: OutboundMediaBudget,
  prunable?: PrunableMediaTotals
): { toOmitBytes: number; toOmitImages: number } {
  const rawToOmitBytes =
    totalBytes > budget.highBytes
      ? Math.ceil((totalBytes - budget.targetBytes) / budget.stepBytes) * budget.stepBytes
      : 0
  const rawToOmitImages =
    totalImages > budget.highImages
      ? Math.ceil((totalImages - budget.targetImages) / budget.stepImages) * budget.stepImages
      : 0

  if (!prunable) {
    return { toOmitBytes: rawToOmitBytes, toOmitImages: rawToOmitImages }
  }

  // Cap omission to prunable step multiples so a heavy protected turn cannot force every turn to re-prune.
  const prunableBytes = Math.max(0, prunable.bytes)
  const prunableImages = Math.max(0, prunable.images)
  const maxStableOmitBytes = Math.floor(prunableBytes / budget.stepBytes) * budget.stepBytes
  const protectedImages = Math.max(0, totalImages - prunableImages)
  const minImagesToDrop = Math.max(0, totalImages - budget.highImages)
  const maxStableOmitImages =
    protectedImages >= budget.highImages
      ? prunableImages
      : Math.min(
          prunableImages,
          Math.max(minImagesToDrop, Math.floor(prunableImages / budget.stepImages) * budget.stepImages)
        )

  return {
    toOmitBytes: Math.min(rawToOmitBytes, maxStableOmitBytes),
    toOmitImages: Math.min(rawToOmitImages, maxStableOmitImages)
  }
}

export function computeShortSha256(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8)
}

function getMemoryVariant(key: string): VariantCacheEntry | null | undefined {
  if (!variantMemoryCache.has(key)) return undefined
  const cached = variantMemoryCache.get(key)!
  variantMemoryCache.delete(key)
  variantMemoryCache.set(key, cached)
  return cached
}

function setMemoryVariant(key: string, value: VariantCacheEntry | null): void {
  variantMemoryCache.delete(key)
  variantMemoryCache.set(key, value)
  if (variantMemoryCache.size > VARIANT_MEMORY_CACHE_SIZE) {
    variantMemoryCache.delete(variantMemoryCache.keys().next().value!)
  }
}

function resolveDiskCacheDir(): string | undefined {
  try {
    return application.getPath('feature.ai.media_cache')
  } catch {
    return undefined
  }
}

async function readDiskVariant(cacheKey: string): Promise<VariantCacheEntry | undefined> {
  const dir = resolveDiskCacheDir()
  if (!dir) return undefined
  try {
    const raw = await readFile(path.join(dir, `${cacheKey}.json`), 'utf8')
    const parsed = JSON.parse(raw) as Partial<VariantCacheEntry>
    if (typeof parsed.mimeType === 'string' && typeof parsed.base64 === 'string') {
      return { mimeType: parsed.mimeType, base64: parsed.base64 }
    }
  } catch {
    // Cache miss or unreadable disposable cache; recompute deterministically.
  }
  return undefined
}

async function writeDiskVariant(cacheKey: string, entry: VariantCacheEntry): Promise<void> {
  const dir = resolveDiskCacheDir()
  if (!dir) return
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, `${cacheKey}.json`), JSON.stringify(entry), 'utf8')
    const files = await readdir(dir)
    if (files.length <= VARIANT_DISK_CACHE_MAX_FILES) return
    const stats = await Promise.all(
      files.map(async (name) => {
        const fullPath = path.join(dir, name)
        try {
          const info = await stat(fullPath)
          return { fullPath, mtimeMs: info.mtimeMs }
        } catch {
          return undefined
        }
      })
    )
    const sorted = stats
      .filter((item): item is { fullPath: string; mtimeMs: number } => item !== undefined)
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
    const excess = sorted.length - VARIANT_DISK_CACHE_MAX_FILES
    for (let i = 0; i < excess; i++) {
      await unlink(sorted[i].fullPath).catch(() => undefined)
    }
  } catch {
    // Disposable cache writes are best-effort.
  }
}

export async function compactOutboundImageBase64(
  base64: string,
  mimeType: string,
  mode: OutboundImageVariantMode,
  thresholdBytes: number
): Promise<{ base64: string; mimeType: string; savedBytes: number } | null> {
  if (mimeType === 'image/svg+xml' || base64.length <= thresholdBytes) return null
  const profile = mode === 'current-turn' ? 'cur-q80' : 'hist-1568-384k'
  const cacheKey = `${createHash('sha256').update(base64).digest('hex')}_${profile}`

  const memCached = getMemoryVariant(cacheKey)
  if (memCached !== undefined) {
    if (memCached === null || memCached.base64.length >= base64.length) return null
    return {
      base64: memCached.base64,
      mimeType: memCached.mimeType,
      savedBytes: base64.length - memCached.base64.length
    }
  }

  const diskCached = await readDiskVariant(cacheKey)
  if (diskCached !== undefined) {
    setMemoryVariant(cacheKey, diskCached)
    if (diskCached.base64.length >= base64.length) return null
    return {
      base64: diskCached.base64,
      mimeType: diskCached.mimeType,
      savedBytes: base64.length - diskCached.base64.length
    }
  }

  let entry: VariantCacheEntry | null = null
  try {
    const rawBytes = Buffer.from(base64, 'base64')
    const result =
      mode === 'current-turn'
        ? await reencodeImageSameDimensions(rawBytes, 80)
        : await compactHistoricalImage(rawBytes, {
            maxEdge: HISTORICAL_IMAGE_MAX_EDGE,
            targetWireBytes: HISTORICAL_IMAGE_TARGET_WIRE_BYTES
          })
    if (result) {
      const candidateBase64 = result.data.toString('base64')
      if (candidateBase64.length < base64.length) {
        entry = { mimeType: result.mimeType, base64: candidateBase64 }
      }
    }
  } catch {
    // Undecodable bytes pass through unchanged so the upstream/adapter error stays intact.
  }

  setMemoryVariant(cacheKey, entry)
  if (entry === null) return null
  void writeDiskVariant(cacheKey, entry)
  return {
    base64: entry.base64,
    mimeType: entry.mimeType,
    savedBytes: base64.length - entry.base64.length
  }
}

export async function compactOutboundImageDataUrl(
  url: string,
  mimeType: string,
  mode: OutboundImageVariantMode,
  thresholdWireBytes: number
): Promise<{ url: string; mediaType: string; savedBytes: number } | null> {
  if (mimeType === 'image/svg+xml' || url.length <= thresholdWireBytes) return null
  const parsed = parseDataUrl(url)
  if (!parsed?.isBase64) return null
  const compacted = await compactOutboundImageBase64(parsed.data, mimeType, mode, Math.max(0, thresholdWireBytes - 32))
  if (!compacted) return null
  const candidateUrl = `data:${compacted.mimeType};base64,${compacted.base64}`
  if (candidateUrl.length >= url.length) return null
  return {
    url: candidateUrl,
    mediaType: compacted.mimeType,
    savedBytes: url.length - candidateUrl.length
  }
}

const FIT_CACHE_BUCKET_BYTES = 64 * KiB

export async function fitOutboundImageBase64(
  base64: string,
  mimeType: string,
  targetWireBytes: number
): Promise<{ base64: string; mimeType: string; savedBytes: number } | null> {
  if (mimeType === 'image/svg+xml' || targetWireBytes <= 0 || base64.length <= targetWireBytes) return null
  const bucketedTarget = Math.max(
    FIT_CACHE_BUCKET_BYTES,
    Math.floor(targetWireBytes / FIT_CACHE_BUCKET_BYTES) * FIT_CACHE_BUCKET_BYTES
  )
  const effectiveTarget = Math.min(targetWireBytes, bucketedTarget)
  const cacheKey = `${createHash('sha256').update(base64).digest('hex')}_fit-${effectiveTarget}`

  const memCached = getMemoryVariant(cacheKey)
  if (memCached !== undefined) {
    if (memCached === null || memCached.base64.length >= base64.length) return null
    return {
      base64: memCached.base64,
      mimeType: memCached.mimeType,
      savedBytes: base64.length - memCached.base64.length
    }
  }

  const diskCached = await readDiskVariant(cacheKey)
  if (diskCached !== undefined) {
    setMemoryVariant(cacheKey, diskCached)
    if (diskCached.base64.length >= base64.length) return null
    return {
      base64: diskCached.base64,
      mimeType: diskCached.mimeType,
      savedBytes: base64.length - diskCached.base64.length
    }
  }

  let entry: VariantCacheEntry | null = null
  try {
    const rawBytes = Buffer.from(base64, 'base64')
    const result = await fitImageToWireBudget(rawBytes, effectiveTarget)
    if (result) {
      const candidateBase64 = result.data.toString('base64')
      if (candidateBase64.length < base64.length) {
        entry = { mimeType: result.mimeType, base64: candidateBase64 }
      }
    }
  } catch {
    // Undecodable bytes pass through so the caller can fall back to an omission placeholder or local guard.
  }

  setMemoryVariant(cacheKey, entry)
  if (entry === null) return null
  void writeDiskVariant(cacheKey, entry)
  return {
    base64: entry.base64,
    mimeType: entry.mimeType,
    savedBytes: base64.length - entry.base64.length
  }
}

export async function fitOutboundImageDataUrl(
  url: string,
  mimeType: string,
  targetWireBytes: number
): Promise<{ url: string; mediaType: string; savedBytes: number } | null> {
  if (mimeType === 'image/svg+xml' || targetWireBytes <= 0 || url.length <= targetWireBytes) return null
  const parsed = parseDataUrl(url)
  if (!parsed?.isBase64) return null
  const fitted = await fitOutboundImageBase64(parsed.data, mimeType, Math.max(0, targetWireBytes - 32))
  if (!fitted) return null
  const candidateUrl = `data:${fitted.mimeType};base64,${fitted.base64}`
  if (candidateUrl.length >= url.length) return null
  return {
    url: candidateUrl,
    mediaType: fitted.mimeType,
    savedBytes: url.length - candidateUrl.length
  }
}

/**
 * Water-filling wire budget allocator: items already within their equal share keep their full size,
 * and oversized items share the remaining budget evenly.
 */
export function allocateImageWireBudgets(wireSizes: readonly number[], availableBytes: number): Map<number, number> {
  const targets = new Map<number, number>()
  if (wireSizes.length === 0) return targets
  const total = wireSizes.reduce((sum, size) => sum + size, 0)
  if (total <= availableBytes) return targets

  const sorted = wireSizes.map((size, index) => ({ size, index })).sort((a, b) => a.size - b.size)
  let remainingBudget = Math.max(0, availableBytes)
  let remainingCount = sorted.length

  for (const item of sorted) {
    const share = remainingCount > 0 ? Math.floor(remainingBudget / remainingCount) : 0
    if (item.size <= share) {
      remainingBudget -= item.size
      remainingCount--
    } else {
      targets.set(item.index, share)
    }
  }
  return targets
}

function estimateSerializedNonMediaBytes(messages: readonly UIMessage[]): number {
  let bytes = 64
  for (const message of messages) {
    bytes += 96
    for (const part of message.parts) {
      if (inlineMediaWireBytes(part) > 0) {
        bytes += 128
        continue
      }
      if (part.type === 'text') {
        bytes += Buffer.byteLength(part.text, 'utf8') + 32
      } else {
        try {
          bytes += Buffer.byteLength(JSON.stringify(part), 'utf8') + 16
        } catch {
          bytes += 128
        }
      }
    }
  }
  return bytes
}

function mediaModalityOf(mimeType: string): 'image' | 'pdf' | 'video' | 'audio' | 'media' {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType === 'application/pdf') return 'pdf'
  if (mimeType.startsWith('video/')) return 'video'
  if (mimeType.startsWith('audio/')) return 'audio'
  return 'media'
}

export interface OmittedMediaPlaceholderMeta {
  name?: string
  mimeType: string
  width?: number
  height?: number
  sha256?: string
  sourcePath?: string
  recoveryHint?: 'tool' | 'read_file'
}

function formatMediaDetails(
  meta: Pick<OmittedMediaPlaceholderMeta, 'mimeType' | 'width' | 'height' | 'sha256'>
): string {
  const parts = [meta.mimeType]
  if (meta.width && meta.height) parts.push(`${meta.width}x${meta.height}px`)
  if (meta.sha256) parts.push(`sha256:${meta.sha256.slice(0, 8)}`)
  return parts.join(', ')
}

export function formatBudgetOmittedMediaPlaceholder(meta: OmittedMediaPlaceholderMeta): string {
  const identity = meta.name ? JSON.stringify(meta.name) : '"media"'
  const details = formatMediaDetails(meta)
  if (meta.sourcePath) {
    return `[media omitted from this request to fit budget; ${identity} (${details}). Original file preserved at ${JSON.stringify(meta.sourcePath)} — re-read with a file/image tool if needed.]`
  }
  if (meta.recoveryHint === 'read_file' && meta.name) {
    return `[media omitted from this request to fit budget; ${identity} (${details}). Use the read_file tool to inspect it again if needed.]`
  }
  return `[media omitted from this request to fit budget; ${identity} (${details}). No local path available; ask the user to share it again if needed.]`
}

export function formatUnsupportedModalityPlaceholder(meta: {
  modality: 'image' | 'pdf' | 'video' | 'audio'
  name?: string
  mimeType: string
  sha256?: string
  sourcePath?: string
}): string {
  const identity = meta.name ? JSON.stringify(meta.name) : '"media"'
  const details = formatMediaDetails(meta)
  const suffix = meta.sourcePath ? ` Original file preserved at ${JSON.stringify(meta.sourcePath)}.` : ''
  return `[media omitted because this model does not accept ${meta.modality} input; ${identity} (${details}).${suffix}]`
}

export function formatRejectedMediaPlaceholder(meta: {
  modality: 'image' | 'pdf' | 'video' | 'audio' | 'media'
  reason: string
  name?: string
  mimeType: string
  sha256?: string
}): string {
  const identity = meta.name ? JSON.stringify(meta.name) : '"media"'
  const details = formatMediaDetails(meta)
  return `[media omitted because the provider rejected this ${meta.modality} payload (${meta.reason}); ${identity} (${details}).]`
}

export function formatUnavailableMediaPlaceholder(meta: {
  modality: 'image' | 'pdf' | 'video' | 'audio'
  name?: string
  mimeType: string
  width?: number
  height?: number
  sourcePath?: string
}): string {
  const identity = meta.name ? JSON.stringify(meta.name) : '"media"'
  const details = formatMediaDetails(meta)
  const suffix = meta.sourcePath ? ` Original path: ${JSON.stringify(meta.sourcePath)}.` : ''
  return `[${meta.modality} attachment unavailable: the stored ${meta.modality} file could not be read; ${identity} (${details}).${suffix}]`
}

/** Extracts a readable file path from tool arguments objects (`read`, `view_image`, etc.). */
export function extractPathFromToolArgs(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  for (const key of ['path', 'file_path', 'filePath']) {
    if (typeof record[key] === 'string' && record[key].trim().length > 0) {
      return record[key].trim()
    }
  }
  return undefined
}

const TRACKED_MEDIA_PREFIXES = ['image/', 'application/pdf', 'video/', 'audio/'] as const

export function inlineMediaWireBytes(part: UIMessage['parts'][number]): number {
  if (part.type !== 'file' || !part.url.startsWith('data:')) return 0
  return TRACKED_MEDIA_PREFIXES.some((prefix) => part.mediaType.startsWith(prefix)) ? part.url.length : 0
}

export function isInlineImagePart(part: UIMessage['parts'][number]): boolean {
  return part.type === 'file' && part.mediaType.startsWith('image/') && part.url.startsWith('data:')
}

/**
 * Current-turn boundary invariant: every message after the last assistant message,
 * or the last user message when an assistant message ends history.
 */
export function resolveProtectedMessageIndex(messages: readonly { role: string }[]): number {
  if (messages.length === 0) return 0
  const lastAssistant = messages.findLastIndex((message) => message.role === 'assistant')
  if (lastAssistant < messages.length - 1) return lastAssistant + 1
  const lastUser = messages.findLastIndex((message) => message.role === 'user')
  return lastUser >= 0 ? lastUser : messages.length - 1
}

export async function compactOutboundMedia<T extends UIMessage>(
  messages: T[],
  options: { bodyLimit: number }
): Promise<{ messages: T[]; reencodedCount: number; savedBytes: number }> {
  const protectedIndex = resolveProtectedMessageIndex(messages)
  const currentTurnThreshold = currentTurnMaxImageBytesFor(options.bodyLimit)
  let reencodedCount = 0
  let savedBytes = 0
  const next: T[] = []

  for (const [messageIndex, message] of messages.entries()) {
    const mode: OutboundImageVariantMode = messageIndex >= protectedIndex ? 'current-turn' : 'historical'
    const threshold = mode === 'current-turn' ? currentTurnThreshold : HISTORICAL_IMAGE_COMPACT_THRESHOLD
    let parts: T['parts'] | undefined

    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type !== 'file' || !part.mediaType.startsWith('image/') || !part.url.startsWith('data:')) continue
      if (part.url.length <= threshold || part.mediaType === 'image/svg+xml') continue
      const compacted = await compactOutboundImageDataUrl(part.url, part.mediaType, mode, threshold)
      if (!compacted) continue
      parts ??= [...message.parts] as T['parts']
      parts[partIndex] = { ...part, mediaType: compacted.mediaType, url: compacted.url }
      reencodedCount++
      savedBytes += compacted.savedBytes
    }
    next.push(parts ? { ...message, parts } : message)
  }

  let working = reencodedCount > 0 ? next : messages

  // Pass 2: if protected current-turn media alone exceeds the hard wire cap, fit oversized images.
  const hardCap = hardOutboundPayloadCapFor(options.bodyLimit)
  let protectedNonImageMediaBytes = 0
  const protectedImages: Array<{
    messageIndex: number
    partIndex: number
    wireBytes: number
    mediaType: string
    url: string
  }> = []

  for (let messageIndex = protectedIndex; messageIndex < working.length; messageIndex++) {
    const message = working[messageIndex]
    for (const [partIndex, part] of message.parts.entries()) {
      const bytes = inlineMediaWireBytes(part)
      if (bytes === 0 || part.type !== 'file') continue
      if (isInlineImagePart(part) && part.mediaType !== 'image/svg+xml') {
        protectedImages.push({ messageIndex, partIndex, wireBytes: bytes, mediaType: part.mediaType, url: part.url })
      } else {
        protectedNonImageMediaBytes += bytes
      }
    }
  }

  const protectedImageBytes = protectedImages.reduce((sum, item) => sum + item.wireBytes, 0)
  // Avoid serializing structured text/tool outputs when there are no protected images to fit.
  const nonMediaBytes = protectedImages.length > 0 ? estimateSerializedNonMediaBytes(working) : 0
  const availableForProtectedImages = Math.max(0, hardCap - nonMediaBytes - protectedNonImageMediaBytes)
  if (protectedImages.length > 0 && protectedImageBytes > availableForProtectedImages) {
    const perImageTargets = allocateImageWireBudgets(
      protectedImages.map((item) => item.wireBytes),
      availableForProtectedImages
    )
    let fittedMessages: T[] | undefined
    for (const [idx, targetBytes] of perImageTargets.entries()) {
      const item = protectedImages[idx]
      const fitted = await fitOutboundImageDataUrl(item.url, item.mediaType, targetBytes)
      if (!fitted) continue
      fittedMessages ??= [...working]
      const targetMessage = fittedMessages[item.messageIndex]
      const updatedParts = [...targetMessage.parts] as T['parts']
      const origPart = updatedParts[item.partIndex]
      if (origPart.type === 'file') {
        updatedParts[item.partIndex] = { ...origPart, mediaType: fitted.mediaType, url: fitted.url }
        fittedMessages[item.messageIndex] = { ...targetMessage, parts: updatedParts }
        reencodedCount++
        savedBytes += fitted.savedBytes
      }
    }
    if (fittedMessages) working = fittedMessages
  }

  return reencodedCount > 0
    ? { messages: working, reencodedCount, savedBytes }
    : { messages, reencodedCount, savedBytes }
}

const TOOL_ATTACHMENT_ANCHOR_RE = /^\[tool-result attachment call_id="([^"]+)"/

function collectToolCallPaths(messages: readonly UIMessage[]): Map<string, string> {
  const paths = new Map<string, string>()
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'dynamic-tool' || typeof part.toolCallId !== 'string') continue
      const toolPath = extractPathFromToolArgs(part.input)
      if (toolPath) paths.set(part.toolCallId, toolPath)
    }
  }
  return paths
}

export function pruneOutboundMedia<T extends UIMessage>(
  messages: T[],
  budget: OutboundMediaBudget,
  options?: { recoveryHint?: 'tool' | 'read_file'; readFileHandles?: ReadonlyMap<string, string>; bodyLimit?: number }
): { messages: T[]; omittedCount: number; omittedBytes: number } {
  const protectedIndex = resolveProtectedMessageIndex(messages)
  let totalBytes = 0
  let totalImages = 0
  let prunableBytes = 0
  let prunableImages = 0
  messages.forEach((message, index) => {
    for (const part of message.parts) {
      const bytes = inlineMediaWireBytes(part)
      totalBytes += bytes
      const isImage = isInlineImagePart(part)
      if (isImage) totalImages++
      if (index < protectedIndex) {
        prunableBytes += bytes
        if (isImage) prunableImages++
      }
    }
  })

  const hardCap = options?.bodyLimit !== undefined ? hardOutboundPayloadCapFor(options.bodyLimit) : undefined
  // Skip non-media payload estimation when no inline media exists for pruning to act on.
  const nonMediaBytes = hardCap !== undefined && totalBytes > 0 ? estimateSerializedNonMediaBytes(messages) : 0
  const exceedsSoftBudget = totalBytes > budget.highBytes || totalImages > budget.highImages
  const exceedsHardCap = hardCap !== undefined && totalBytes + nonMediaBytes > hardCap
  if (!exceedsSoftBudget && !exceedsHardCap) {
    return { messages, omittedCount: 0, omittedBytes: 0 }
  }

  const { toOmitBytes: softOmitBytes, toOmitImages } = computeBudgetOmissionTargets(totalBytes, totalImages, budget, {
    bytes: prunableBytes,
    images: prunableImages
  })
  const hardExcessBytes = hardCap !== undefined ? Math.max(0, totalBytes + nonMediaBytes - hardCap) : 0
  const toOmitBytes = Math.max(softOmitBytes, hardExcessBytes)

  const toolCallPaths = collectToolCallPaths(messages)
  let omittedBytes = 0
  let omittedImages = 0
  let omittedCount = 0

  const next = messages.map((message, index) => {
    if (index >= protectedIndex || (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages)) {
      return message
    }
    let changed = false
    const parts = message.parts.map((part, partIndex) => {
      if (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages) return part
      const bytes = inlineMediaWireBytes(part)
      if (bytes === 0 || part.type !== 'file') return part
      const isImage = isInlineImagePart(part)
      if (omittedBytes >= toOmitBytes && !isImage) return part

      const prevPart = partIndex > 0 ? message.parts[partIndex - 1] : undefined
      const anchorCallId = prevPart?.type === 'text' ? TOOL_ATTACHMENT_ANCHOR_RE.exec(prevPart.text)?.[1] : undefined
      const sourcePath = anchorCallId ? toolCallPaths.get(anchorCallId) : undefined
      const isAudioOrVideo = part.mediaType.startsWith('audio/') || part.mediaType.startsWith('video/')
      const fileEntryId = readCherryMeta(part)?.fileEntryId
      const readFileHandle =
        !isAudioOrVideo && fileEntryId && options?.readFileHandles
          ? options.readFileHandles.get(fileEntryId)
          : undefined
      const recoveryHint =
        options?.readFileHandles !== undefined
          ? readFileHandle
            ? 'read_file'
            : undefined
          : options?.recoveryHint === 'read_file' && isAudioOrVideo
            ? undefined
            : options?.recoveryHint

      omittedBytes += bytes
      omittedCount++
      if (isImage) omittedImages++
      changed = true

      const text = formatBudgetOmittedMediaPlaceholder({
        name: readFileHandle ?? part.filename ?? (sourcePath ? path.basename(sourcePath) : undefined),
        mimeType: part.mediaType,
        sha256: computeShortSha256(part.url),
        sourcePath,
        recoveryHint
      })
      return { type: 'text' as const, text }
    })
    return changed ? { ...message, parts } : message
  })

  // If protected current-turn media alone still breaches `hardCap`, replace largest parts with visible notes.
  if (hardCap !== undefined && totalBytes - omittedBytes + nonMediaBytes > hardCap) {
    let remainingTotal = totalBytes - omittedBytes + nonMediaBytes
    const currentCandidates: Array<{ messageIndex: number; partIndex: number; bytes: number }> = []
    for (let messageIndex = protectedIndex; messageIndex < next.length; messageIndex++) {
      next[messageIndex].parts.forEach((part, partIndex) => {
        const bytes = inlineMediaWireBytes(part)
        if (bytes > 0 && part.type === 'file') {
          currentCandidates.push({ messageIndex, partIndex, bytes })
        }
      })
    }
    currentCandidates.sort((a, b) => b.bytes - a.bytes)
    const replacements = new Map<string, boolean>()
    for (const candidate of currentCandidates) {
      if (remainingTotal <= hardCap) break
      replacements.set(`${candidate.messageIndex}:${candidate.partIndex}`, true)
      remainingTotal -= candidate.bytes
    }
    if (replacements.size > 0) {
      for (let messageIndex = protectedIndex; messageIndex < next.length; messageIndex++) {
        let changed = false
        const parts = next[messageIndex].parts.map((part, partIndex) => {
          if (!replacements.has(`${messageIndex}:${partIndex}`) || part.type !== 'file') return part
          const bytes = inlineMediaWireBytes(part)
          omittedBytes += bytes
          omittedCount++
          changed = true
          const text = formatRejectedMediaPlaceholder({
            modality: mediaModalityOf(part.mediaType),
            reason: 'exceeds provider payload limit',
            name: part.filename,
            mimeType: part.mediaType,
            sha256: computeShortSha256(part.url)
          })
          return { type: 'text' as const, text }
        })
        if (changed) next[messageIndex] = { ...next[messageIndex], parts }
      }
    }
  }

  return omittedCount > 0 ? { messages: next, omittedCount, omittedBytes } : { messages, omittedCount, omittedBytes }
}

interface ModelImageSlot {
  key: string
  messageIndex: number
  partIndex: number
  subIndex?: number
  data: string
  mediaType: string
  preserveGeometry: boolean
  isDataUrl: boolean
  filename?: string
}

function isAutomationObservationText(text: unknown): boolean {
  return typeof text === 'string' && text.startsWith('OBSERVATION ')
}

function extractInlineBase64Image(
  value: unknown,
  mediaType: string | undefined
): { data: string; mediaType: string; isDataUrl: boolean } | null {
  if (typeof value !== 'string') return null
  if (value.startsWith('data:')) {
    const parsed = parseDataUrl(value)
    if (!parsed?.isBase64 || !parsed.mediaType?.startsWith('image/')) return null
    return { data: parsed.data, mediaType: parsed.mediaType, isDataUrl: true }
  }
  if (!mediaType?.startsWith('image/')) return null
  return { data: value, mediaType, isDataUrl: false }
}

function collectModelMessageImages(messages: readonly ModelMessage[]): {
  slots: ModelImageSlot[]
  nonMediaBytes: number
} {
  const slots: ModelImageSlot[] = []
  let nonMediaBytes = 64

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]
    nonMediaBytes += 96
    if (!Array.isArray(message.content)) {
      nonMediaBytes += typeof message.content === 'string' ? Buffer.byteLength(message.content, 'utf8') + 32 : 128
      continue
    }

    const userHasObservation =
      message.role === 'user' &&
      message.content.some((part) => part.type === 'text' && isAutomationObservationText(part.text))

    for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
      const part = message.content[partIndex]
      if (message.role === 'user' && part.type === 'image') {
        const extracted = extractInlineBase64Image(part.image, part.mediaType)
        if (extracted) {
          slots.push({
            key: `${messageIndex}:${partIndex}`,
            messageIndex,
            partIndex,
            ...extracted,
            preserveGeometry:
              userHasObservation || part.providerOptions?.cherry?.[PRESERVE_IMAGE_GEOMETRY_OPTION] === true
          })
          nonMediaBytes += 128
          continue
        }
      } else if (message.role === 'user' && part.type === 'file' && part.mediaType?.startsWith('image/')) {
        const extracted = extractInlineBase64Image(part.data, part.mediaType)
        if (extracted) {
          slots.push({
            key: `${messageIndex}:${partIndex}`,
            messageIndex,
            partIndex,
            ...extracted,
            preserveGeometry:
              userHasObservation || part.providerOptions?.cherry?.[PRESERVE_IMAGE_GEOMETRY_OPTION] === true,
            filename: part.filename
          })
          nonMediaBytes += 128
          continue
        }
      } else if (message.role === 'tool' && part.type === 'tool-result' && part.output.type === 'content') {
        const outputValue = part.output.value
        const toolHasObservation = outputValue.some(
          (item) => item.type === 'text' && isAutomationObservationText(item.text)
        )
        let countedPartBytes = false
        for (let subIndex = 0; subIndex < outputValue.length; subIndex++) {
          const item = outputValue[subIndex]
          if (item.type === 'image-data') {
            const extracted = extractInlineBase64Image(item.data, item.mediaType)
            if (extracted) {
              slots.push({
                key: `${messageIndex}:${partIndex}:${subIndex}`,
                messageIndex,
                partIndex,
                subIndex,
                ...extracted,
                preserveGeometry: toolHasObservation
              })
              nonMediaBytes += 128
              countedPartBytes = true
              continue
            }
          } else if (item.type === 'file-data' && item.mediaType?.startsWith('image/')) {
            const extracted = extractInlineBase64Image(item.data, item.mediaType)
            if (extracted) {
              slots.push({
                key: `${messageIndex}:${partIndex}:${subIndex}`,
                messageIndex,
                partIndex,
                subIndex,
                ...extracted,
                preserveGeometry: toolHasObservation,
                filename: item.filename
              })
              nonMediaBytes += 128
              countedPartBytes = true
              continue
            }
          }
          try {
            nonMediaBytes += Buffer.byteLength(JSON.stringify(item), 'utf8') + 16
          } catch {
            nonMediaBytes += 128
          }
        }
        if (countedPartBytes) {
          nonMediaBytes += 64
          continue
        }
        continue
      }

      if (part.type === 'text') {
        nonMediaBytes += Buffer.byteLength(part.text, 'utf8') + 32
      } else {
        try {
          nonMediaBytes += Buffer.byteLength(JSON.stringify(part), 'utf8') + 16
        } catch {
          nonMediaBytes += 128
        }
      }
    }
  }

  return { slots, nonMediaBytes }
}

const SAME_DIMENSION_QUALITY_LADDER = [80, 65, 50, 35] as const

async function fitOutboundImageSameDimensionsBase64(
  base64: string,
  mimeType: string,
  targetWireBytes: number
): Promise<{ base64: string; mimeType: string; savedBytes: number } | null> {
  if (mimeType === 'image/svg+xml' || targetWireBytes <= 0 || base64.length <= targetWireBytes) return null
  try {
    const rawBytes = Buffer.from(base64, 'base64')
    let best: VariantCacheEntry | null = null
    for (const quality of SAME_DIMENSION_QUALITY_LADDER) {
      const result = await reencodeImageSameDimensions(rawBytes, quality)
      if (!result) return null
      const candidateBase64 = result.data.toString('base64')
      if (candidateBase64.length < base64.length && (!best || candidateBase64.length < best.base64.length)) {
        best = { mimeType: result.mimeType, base64: candidateBase64 }
      }
      if (candidateBase64.length <= targetWireBytes) break
    }
    if (!best) return null
    return {
      base64: best.base64,
      mimeType: best.mimeType,
      savedBytes: base64.length - best.base64.length
    }
  } catch {
    return null
  }
}

/**
 * Enforce a declared provider hard body limit on AI SDK `ModelMessage[]` during tool-loop steps
 * (after `routeToolResultMedia` emits `image-data` parts).
 */
export async function fitModelMessagesToHardBodyLimit(
  messages: ModelMessage[],
  hardBodyLimit: number
): Promise<ModelMessage[]> {
  const hardCap = hardOutboundPayloadCapFor(hardBodyLimit)
  const { slots, nonMediaBytes } = collectModelMessageImages(messages)
  if (slots.length === 0) return messages

  const imageWireBytes = (slot: ModelImageSlot): number =>
    slot.isDataUrl ? slot.data.length + slot.mediaType.length + 13 : slot.data.length
  let totalBytes = nonMediaBytes + slots.reduce((sum, slot) => sum + imageWireBytes(slot), 0)
  if (totalBytes <= hardCap) return messages

  const replacements = new Map<
    string,
    { kind: 'text'; text: string } | { kind: 'image'; data: string; mediaType: string }
  >()
  const latestImageMessageIndex = Math.max(...slots.map((slot) => slot.messageIndex))

  // 1. Omit historical images (from earlier messages than the latest image-bearing message), oldest first.
  for (const slot of slots) {
    if (totalBytes <= hardCap) break
    if (slot.messageIndex >= latestImageMessageIndex) continue
    const text = formatBudgetOmittedMediaPlaceholder({
      name: slot.filename,
      mimeType: slot.mediaType,
      sha256: computeShortSha256(slot.data)
    })
    replacements.set(slot.key, { kind: 'text', text })
    totalBytes -= imageWireBytes(slot)
  }

  // 2. Fit remaining images: re-encode geometry-preserving screenshots at identical dimensions first.
  if (totalBytes > hardCap) {
    const remaining = slots.filter((slot) => !replacements.has(slot.key))
    const currentSlotWireBytes = (slot: ModelImageSlot): number => {
      const existing = replacements.get(slot.key)
      if (existing?.kind === 'image') {
        return slot.isDataUrl ? existing.data.length + existing.mediaType.length + 13 : existing.data.length
      }
      return imageWireBytes(slot)
    }
    const geometrySlots = remaining.filter((slot) => slot.preserveGeometry && slot.mediaType !== 'image/svg+xml')
    const resizable = remaining.filter((slot) => !slot.preserveGeometry && slot.mediaType !== 'image/svg+xml')
    if (geometrySlots.length > 0) {
      const fixedOtherBytes = remaining
        .filter((slot) => !slot.preserveGeometry && slot.mediaType === 'image/svg+xml')
        .reduce((sum, slot) => sum + imageWireBytes(slot), 0)
      const availableForGeometry = Math.max(0, hardCap - nonMediaBytes - fixedOtherBytes)
      const geometryTargets = allocateImageWireBudgets(
        geometrySlots.map((slot) => imageWireBytes(slot)),
        availableForGeometry
      )
      for (let i = 0; i < geometrySlots.length; i++) {
        const target = geometryTargets.get(i)
        if (target === undefined) continue
        const slot = geometrySlots[i]
        const fitted = await fitOutboundImageSameDimensionsBase64(slot.data, slot.mediaType, Math.max(0, target - 32))
        if (!fitted) continue
        const oldWire = imageWireBytes(slot)
        const newWire = slot.isDataUrl ? fitted.base64.length + fitted.mimeType.length + 13 : fitted.base64.length
        if (newWire < oldWire) {
          replacements.set(slot.key, { kind: 'image', data: fitted.base64, mediaType: fitted.mimeType })
          totalBytes -= oldWire - newWire
        }
      }
    }
    if (totalBytes > hardCap && resizable.length > 0) {
      const preservedBytes = remaining
        .filter((slot) => slot.preserveGeometry || slot.mediaType === 'image/svg+xml')
        .reduce((sum, slot) => sum + currentSlotWireBytes(slot), 0)
      const availableForResizable = Math.max(0, hardCap - nonMediaBytes - preservedBytes)
      const targets = allocateImageWireBudgets(
        resizable.map((slot) => imageWireBytes(slot)),
        availableForResizable
      )
      for (let i = 0; i < resizable.length; i++) {
        const target = targets.get(i)
        if (target === undefined) continue
        const slot = resizable[i]
        const fitted = await fitOutboundImageBase64(slot.data, slot.mediaType, Math.max(0, target - 32))
        if (!fitted) continue
        const oldWire = imageWireBytes(slot)
        const newWire = slot.isDataUrl ? fitted.base64.length + fitted.mimeType.length + 13 : fitted.base64.length
        if (newWire < oldWire) {
          replacements.set(slot.key, { kind: 'image', data: fitted.base64, mediaType: fitted.mimeType })
          totalBytes -= oldWire - newWire
        }
      }
    }
  }

  // 3. Deterministic rejection fallback: drop excess/unfitting images oldest first (freshest screenshot survives if it fits).
  if (totalBytes > hardCap) {
    for (const slot of slots) {
      if (totalBytes <= hardCap) break
      if (replacements.get(slot.key)?.kind === 'text') continue
      const existing = replacements.get(slot.key)
      const currentWire =
        existing?.kind === 'image'
          ? slot.isDataUrl
            ? existing.data.length + existing.mediaType.length + 13
            : existing.data.length
          : imageWireBytes(slot)
      const text = formatRejectedMediaPlaceholder({
        modality: 'image',
        reason: 'exceeds provider payload limit',
        name: slot.filename,
        mimeType: slot.mediaType,
        sha256: computeShortSha256(slot.data)
      })
      replacements.set(slot.key, { kind: 'text', text })
      totalBytes -= currentWire
    }
  }

  if (replacements.size === 0) return messages

  return messages.map((message, messageIndex) => {
    if (!Array.isArray(message.content)) return message
    let messageChanged = false
    const nextContent = message.content.map((part, partIndex) => {
      if (message.role === 'user' && (part.type === 'image' || part.type === 'file')) {
        const rep = replacements.get(`${messageIndex}:${partIndex}`)
        if (!rep) return part
        messageChanged = true
        if (rep.kind === 'text') return { type: 'text' as const, text: rep.text }
        const isUrl =
          typeof (part.type === 'image' ? part.image : part.data) === 'string' &&
          (part.type === 'image' ? part.image : part.data).toString().startsWith('data:')
        const payload = isUrl ? `data:${rep.mediaType};base64,${rep.data}` : rep.data
        return part.type === 'image'
          ? { ...part, image: payload, mediaType: rep.mediaType }
          : { ...part, data: payload, mediaType: rep.mediaType }
      }
      if (message.role === 'tool' && part.type === 'tool-result' && part.output.type === 'content') {
        let toolChanged = false
        const nextValue = part.output.value.map((item, subIndex) => {
          const rep = replacements.get(`${messageIndex}:${partIndex}:${subIndex}`)
          if (!rep) return item
          toolChanged = true
          if (rep.kind === 'text') return { type: 'text' as const, text: rep.text }
          if (item.type === 'image-data') return { ...item, data: rep.data, mediaType: rep.mediaType }
          if (item.type === 'file-data') return { ...item, data: rep.data, mediaType: rep.mediaType }
          return item
        })
        if (!toolChanged) return part
        messageChanged = true
        return { ...part, output: { ...part.output, value: nextValue } }
      }
      return part
    })
    return messageChanged ? ({ ...message, content: nextContent } as ModelMessage) : message
  })
}
