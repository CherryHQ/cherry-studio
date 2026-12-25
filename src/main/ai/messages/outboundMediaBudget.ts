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

import type { UIMessage } from 'ai'

import { application } from '@application'
import { compactHistoricalImage, reencodeImageSameDimensions } from '@main/utils/image'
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

/** Base64 wire length above which an animated PNG is rescued as a first-frame still instead of
 *  passing through intact: Anthropic documents a 10 MB (10,000,000-byte) base64-encoded
 *  per-image ceiling, and a byte-fitting raw APNG (up to the 10 MiB raw cap enforced at
 *  materialization) serializes to up to ~13.3 MiB on the wire. Below this length APNG frames
 *  pass through untouched; above it the alternative is a provider rejection, so the first frame
 *  is sent as a still (the pre-existing compaction behavior for these images). Lower encoded
 *  ceilings (Bedrock) remain a documented limitation, as with the raw cap. */
const APNG_STILL_RESCUE_WIRE_BYTES = 10_000_000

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

export function upstreamBodyLimit(provider: Pick<Provider, 'id' | 'presetProviderId'>): number {
  return matchesPreset(provider, SystemProviderIds['radeon-cloud'])
    ? RADEON_CLOUD_BODY_LIMIT
    : DEFAULT_UPSTREAM_BODY_LIMIT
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

export function computeBudgetOmissionTargets(
  totalBytes: number,
  totalImages: number,
  budget: OutboundMediaBudget
): { toOmitBytes: number; toOmitImages: number } {
  return {
    toOmitBytes:
      totalBytes > budget.highBytes
        ? Math.ceil((totalBytes - budget.targetBytes) / budget.stepBytes) * budget.stepBytes
        : 0,
    toOmitImages:
      totalImages > budget.highImages
        ? Math.ceil((totalImages - budget.targetImages) / budget.stepImages) * budget.stepImages
        : 0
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
  // Profile v2 invalidates disk variants written by earlier builds whose APNG decision differed
  // (flattened unconditionally, then skipped unconditionally), so the rescue rule below is
  // re-derived instead of served from cache. The disk cache is disposable; one recompute per
  // distinct image is the cost.
  const profile = mode === 'current-turn' ? 'cur-q80-v2' : 'hist-1568-384k-v2'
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
    const allowAnimatedPng = base64.length > APNG_STILL_RESCUE_WIRE_BYTES
    const result =
      mode === 'current-turn'
        ? await reencodeImageSameDimensions(rawBytes, 80, { allowAnimatedPng })
        : await compactHistoricalImage(rawBytes, {
            maxEdge: HISTORICAL_IMAGE_MAX_EDGE,
            targetWireBytes: HISTORICAL_IMAGE_TARGET_WIRE_BYTES,
            allowAnimatedPng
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

  return reencodedCount > 0 ? { messages: next, reencodedCount, savedBytes } : { messages, reencodedCount, savedBytes }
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
  options?: { recoveryHint?: 'tool' | 'read_file'; readFileHandles?: ReadonlyMap<string, string> }
): { messages: T[]; omittedCount: number; omittedBytes: number } {
  let totalBytes = 0
  let totalImages = 0
  for (const message of messages) {
    for (const part of message.parts) {
      totalBytes += inlineMediaWireBytes(part)
      if (isInlineImagePart(part)) totalImages++
    }
  }
  if (totalBytes <= budget.highBytes && totalImages <= budget.highImages) {
    return { messages, omittedCount: 0, omittedBytes: 0 }
  }

  const protectedIndex = resolveProtectedMessageIndex(messages)
  const { toOmitBytes, toOmitImages } = computeBudgetOmissionTargets(totalBytes, totalImages, budget)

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

  return omittedCount > 0 ? { messages: next, omittedCount, omittedBytes } : { messages, omittedCount, omittedBytes }
}
