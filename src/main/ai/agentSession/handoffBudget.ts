import { closeSync, openSync, readSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import type { ThreadContextUsage } from '@cherrystudio/agent-runtime'
import { loadGptO200kTokenizer, tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import { isScheduledRunReportPart } from '@shared/data/types/uiParts'

import type { RuntimeKind } from './threadOwnership'

export const DEFAULT_HANDOFF_MAX_TOKENS = 16_000
export const MIN_HANDOFF_TOKENS = 2_000
export const MIN_DELTA_FLOOR_TOKENS = 512
export const MIN_HANDOFF_FLOOR_TOKENS = MIN_DELTA_FLOOR_TOKENS
export const MIN_USEFUL_DELTA_TOKENS = 1_024
export const DEFAULT_IMAGE_FALLBACK_TOKENS = 2_048
export const DEFAULT_FILE_FALLBACK_TOKENS = 4_096
const SYSTEM_REMINDER_OVERHEAD_TOKENS = 256
const FILE_MANIFEST_ENTRY_OVERHEAD_TOKENS = 24
const MAX_IMAGE_HEADER_BYTES = 65_536
const MAX_OUTPUT_RESERVATION_TOKENS = 16_000
const DEFAULT_OUTPUT_RESERVATION_TOKENS = 8_000
const MIN_WORK_RESERVE_TOKENS = 4_000

const RUNTIME_STATIC_BASELINES: Record<RuntimeKind, number> = {
  'claude-code': 16_000,
  local: 6_000,
  'pi-durable': 3_000
}

export type RuntimeStaticOverheadSource = 'live-usage' | 'observed' | 'config-plus-baseline' | 'fallback'

export interface RuntimeStaticOverheadEstimate {
  readonly tokens: number
  readonly source: RuntimeStaticOverheadSource
}

export interface RuntimeStaticOverheadInput {
  readonly runtimeKind?: RuntimeKind
  readonly localProviderId?: string | null
  readonly contextUsage?: ThreadContextUsage
  readonly effectiveWindow: number
  readonly configOverheadTokens?: number
  readonly observedOverheadTokens?: number
}

export interface EvaluateHandoffBudgetInput {
  readonly mode: 'fresh' | 'delta'
  readonly modelContextWindow?: number
  readonly autoCompactThreshold?: number
  readonly maxOutputTokens?: number
  readonly maxTokensCap?: number
  readonly contextUsage?: ThreadContextUsage
  /** Legacy/lightweight native usage fallback when a full ThreadContextUsage snapshot is absent. */
  readonly nativeUsage?: { readonly usedTokens?: number; readonly contextWindow?: number }
  readonly runtimeKind?: RuntimeKind
  readonly localProviderId?: string | null
  readonly configOverheadTokens?: number
  readonly observedOverheadTokens?: number
  readonly currentTurnInputTokens?: number
}

interface HandoffBudgetBase {
  readonly tokenBudget: number
  readonly effectiveWindow?: number
  readonly freshHeadroom?: number
  readonly deltaHeadroom?: number
  readonly runtimeStaticOverhead: RuntimeStaticOverheadEstimate
  readonly currentTurnInputTokens: number
  readonly workReserve: number
}

export type HandoffBudgetDecision =
  | (HandoffBudgetBase & { readonly mode: 'fresh' })
  | (HandoffBudgetBase & { readonly mode: 'fit-delta' })
  | (HandoffBudgetBase & { readonly mode: 'rollover-fresh'; readonly existingThreadBudget: number })

function isPositiveFinite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isNonNegativeFinite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

/** Parse width and height from PNG, GIF, WebP, or JPEG headers without decoding image pixels. */
export function readImageDimensionsFromBytes(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 10) return undefined

  // PNG: 8-byte signature + IHDR chunk (width at 16, height at 20).
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const width = readUint32BE(bytes, 16)
    const height = readUint32BE(bytes, 20)
    return width > 0 && height > 0 ? { width, height } : undefined
  }

  // GIF87a / GIF89a: little-endian width/height at offsets 6..9.
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    const width = readUint16LE(bytes, 6)
    const height = readUint16LE(bytes, 8)
    return width > 0 && height > 0 ? { width, height } : undefined
  }

  // WebP: RIFF....WEBP + VP8X / VP8L / VP8 chunk.
  if (
    bytes.length >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15])
    if (chunk === 'VP8X') {
      const width = readUint24LE(bytes, 24) + 1
      const height = readUint24LE(bytes, 27) + 1
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const b0 = bytes[21]
      const b1 = bytes[22]
      const b2 = bytes[23]
      const b3 = bytes[24]
      const width = (b0 | ((b1 & 0x3f) << 8)) + 1
      const height = (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) + 1
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = readUint16LE(bytes, 26) & 0x3fff
      const height = readUint16LE(bytes, 28) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : undefined
    }
  }

  // JPEG: walk markers until SOF0/1/2/3/5/6/7/9/10/11/13/14/15.
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 4 <= bytes.length) {
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
      if (offset >= bytes.length) break
      const marker = bytes[offset]
      offset += 1
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > bytes.length) break
      const length = readUint16BE(bytes, offset)
      if (length < 2 || offset + length > bytes.length) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && offset + 7 <= bytes.length) {
        const height = readUint16BE(bytes, offset + 3)
        const width = readUint16BE(bytes, offset + 5)
        return width > 0 && height > 0 ? { width, height } : undefined
      }
      offset += length
    }
  }

  return undefined
}

export function estimateImageTokensFromDimensions(width: number, height: number): number {
  if (!isPositiveFinite(width) || !isPositiveFinite(height)) return DEFAULT_IMAGE_FALLBACK_TOKENS
  const maxEdge = Math.max(width, height)
  const scale = maxEdge > 1_568 ? 1_568 / maxEdge : 1
  const scaledW = Math.max(1, Math.round(width * scale))
  const scaledH = Math.max(1, Math.round(height * scale))
  return Math.max(256, Math.min(DEFAULT_IMAGE_FALLBACK_TOKENS, Math.ceil((scaledW * scaledH) / 750)))
}

export function estimateImageTokensFromBytes(bytes: Uint8Array): number {
  const dims = readImageDimensionsFromBytes(bytes)
  return dims ? estimateImageTokensFromDimensions(dims.width, dims.height) : DEFAULT_IMAGE_FALLBACK_TOKENS
}

function readLocalFilePrefix(filePath: string, maxBytes: number): Uint8Array | undefined {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buffer = Buffer.allocUnsafe(maxBytes)
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0)
    return bytesRead > 0 ? buffer.subarray(0, bytesRead) : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close failure on read-only probe.
      }
    }
  }
}

/**
 * Estimate token cost for a single file or image part.
 * Images use header-parsed vision dimensions; non-image `file://` attachments are forwarded to
 * filesystem agents as filename + path manifest lines rather than inline file bytes.
 */
export function estimateFilePartTokens(
  part: Pick<FileUIPart, 'url' | 'mediaType' | 'filename'>,
  countText: (text: string) => number = (text) => tokenxTokenizer.count(text)
): number {
  const mediaType = part.mediaType?.toLowerCase() ?? ''
  const isImage = mediaType.startsWith('image/') || part.url.startsWith('data:image/')
  if (isImage) {
    if (part.url.startsWith('file://')) {
      try {
        const prefix = readLocalFilePrefix(fileURLToPath(part.url), MAX_IMAGE_HEADER_BYTES)
        if (prefix) return estimateImageTokensFromBytes(prefix)
      } catch {
        return DEFAULT_IMAGE_FALLBACK_TOKENS
      }
    } else if (part.url.startsWith('data:')) {
      const comma = part.url.indexOf(',')
      if (comma > 0 && part.url.slice(0, comma).includes(';base64')) {
        try {
          // 32K base64 chars (~24KB binary) is ample for PNG/GIF/WebP/JPEG SOF headers.
          const base64Prefix = part.url.slice(comma + 1, comma + 1 + 32_768)
          const aligned = base64Prefix.slice(0, base64Prefix.length - (base64Prefix.length % 4))
          if (aligned.length > 0) return estimateImageTokensFromBytes(Buffer.from(aligned, 'base64'))
        } catch {
          return DEFAULT_IMAGE_FALLBACK_TOKENS
        }
      }
    }
    return DEFAULT_IMAGE_FALLBACK_TOKENS
  }

  if (part.url.startsWith('file://')) {
    let resolvedPath = part.url
    try {
      resolvedPath = fileURLToPath(part.url)
    } catch {
      // Keep raw URL string when malformed so manifest estimation stays bounded.
    }
    const manifestLine = part.filename ? `- ${JSON.stringify(part.filename)}: ${resolvedPath}` : `- ${resolvedPath}`
    return countText(manifestLine) + FILE_MANIFEST_ENTRY_OVERHEAD_TOKENS
  }
  return DEFAULT_FILE_FALLBACK_TOKENS
}

/** Synchronously estimate current-turn input tokens using a caller-supplied text counter or tokenx fallback. */
export function estimateCurrentTurnInputTokens(
  parts: readonly CherryMessagePart[] | undefined,
  options?: {
    readonly countText?: (text: string) => number
    readonly systemReminder?: boolean
  }
): number {
  const countText = options?.countText ?? ((text: string) => tokenxTokenizer.count(text))
  let total = options?.systemReminder ? SYSTEM_REMINDER_OVERHEAD_TOKENS : 0
  const textSegments: string[] = []
  for (const part of parts ?? []) {
    if (part.type === 'text' && 'text' in part && typeof part.text === 'string' && part.text.length > 0) {
      textSegments.push(part.text)
    } else if (isScheduledRunReportPart(part) && part.data.report.length > 0) {
      textSegments.push(part.data.report)
    } else if (part.type === 'file') {
      total += estimateFilePartTokens(part, countText)
    }
  }
  if (textSegments.length > 0) {
    total += countText(textSegments.join('\n'))
  }
  return total
}

/** Async current-turn estimator backed by the local o200k_base BPE tokenizer (with tokenx fallback). */
export async function estimateCurrentTurnInputTokensBpe(
  parts: readonly CherryMessagePart[] | undefined,
  options?: { readonly systemReminder?: boolean }
): Promise<number> {
  const tokenizer = (await loadGptO200kTokenizer().catch(() => null)) ?? tokenxTokenizer
  return estimateCurrentTurnInputTokens(parts, {
    countText: (text) => tokenizer.count(text),
    systemReminder: options?.systemReminder
  })
}

/**
 * Resolve runtime static overhead (system prompt, built-in tools, MCP tools, skills, memory files)
 * through a 3-tier ladder: L1 live ThreadContextUsage included non-message categories ->
 * L2 observed cold-start calibration or config BPE + runtime baseline -> L3 safe fallback.
 */
export function resolveRuntimeStaticOverhead(input: RuntimeStaticOverheadInput): RuntimeStaticOverheadEstimate {
  const cap = Math.max(0, Math.floor(input.effectiveWindow * 0.45))

  // L1: live runtime category breakdown excluding `messages` and deferred schemas.
  const categories = input.contextUsage?.breakdown?.categories
  if (categories && categories.length > 0) {
    let includedNonMessage = 0
    let sawNonMessageCategory = false
    for (const category of categories) {
      if (category.occupancy !== 'included' || category.key === 'messages') continue
      sawNonMessageCategory = true
      if (isNonNegativeFinite(category.tokens)) includedNonMessage += category.tokens
    }
    if (sawNonMessageCategory && includedNonMessage > 0) {
      return { tokens: Math.min(cap, includedNonMessage), source: 'live-usage' }
    }
  }

  // L2a: calibrated first-turn observation for this backend + workspace.
  if (isPositiveFinite(input.observedOverheadTokens)) {
    return { tokens: Math.min(cap, Math.round(input.observedOverheadTokens)), source: 'observed' }
  }

  // L2b: caller-measured config BPE plus per-runtime baseline.
  if (input.runtimeKind) {
    const baseline = RUNTIME_STATIC_BASELINES[input.runtimeKind]
    const extra = isPositiveFinite(input.configOverheadTokens) ? Math.round(input.configOverheadTokens) : 0
    return { tokens: Math.min(cap, baseline + extra), source: 'config-plus-baseline' }
  }

  // L3: safe fallback for unknown runtimes.
  return {
    tokens: Math.min(4_000, Math.floor(input.effectiveWindow * 0.1)),
    source: 'fallback'
  }
}

function resolveEffectiveWindow(input: EvaluateHandoffBudgetInput): number | undefined {
  const candidates = [
    input.modelContextWindow,
    input.contextUsage?.contextWindow,
    input.nativeUsage?.contextWindow,
    input.autoCompactThreshold
  ].filter(isPositiveFinite)
  return candidates.length > 0 ? Math.min(...candidates) : undefined
}

/**
 * Single authoritative handoff capacity evaluator.
 *
 * - Never double-subtracts runtimeStaticOverhead in delta mode when ThreadContextUsage.used/free is known.
 * - Uses ThreadContextUsage.free directly in delta mode when available.
 * - Signals `rollover-fresh` exclusively for `delta` mode when deltaHeadroom < MIN_USEFUL_DELTA_TOKENS
 *   and a fresh context would offer strictly more headroom.
 */
export function evaluateHandoffBudget(input: EvaluateHandoffBudgetInput): HandoffBudgetDecision {
  const maxCap = Math.max(0, input.maxTokensCap ?? DEFAULT_HANDOFF_MAX_TOKENS)
  const currentTurnInputTokens = Math.max(0, Math.round(input.currentTurnInputTokens ?? 0))
  const effectiveWindow = resolveEffectiveWindow(input)

  if (effectiveWindow === undefined) {
    const fallbackOverhead: RuntimeStaticOverheadEstimate = { tokens: 0, source: 'fallback' }
    const floor = Math.min(maxCap, MIN_HANDOFF_FLOOR_TOKENS)
    const tokenBudget = Math.min(
      maxCap,
      Math.max(floor, maxCap - Math.min(maxCap, Math.floor(currentTurnInputTokens * 0.25)))
    )
    return input.mode === 'delta'
      ? {
          mode: 'fit-delta',
          tokenBudget: maxCap,
          runtimeStaticOverhead: fallbackOverhead,
          currentTurnInputTokens,
          workReserve: 0
        }
      : {
          mode: 'fresh',
          tokenBudget: currentTurnInputTokens === 0 ? maxCap : tokenBudget,
          runtimeStaticOverhead: fallbackOverhead,
          currentTurnInputTokens,
          workReserve: 0
        }
  }

  const runtimeStaticOverhead = resolveRuntimeStaticOverhead({
    runtimeKind: input.runtimeKind,
    localProviderId: input.localProviderId,
    contextUsage: input.contextUsage,
    effectiveWindow,
    configOverheadTokens: input.configOverheadTokens,
    observedOverheadTokens: input.observedOverheadTokens
  })

  const stepReserve = Math.min(8_000, Math.floor(effectiveWindow * 0.15))
  const maxWorkReserve = Math.floor(effectiveWindow * 0.45)
  const rawOutputReserve = Math.min(
    input.contextUsage?.outputReservation?.tokens ?? input.maxOutputTokens ?? DEFAULT_OUTPUT_RESERVATION_TOKENS,
    MAX_OUTPUT_RESERVATION_TOKENS
  )
  const freshWorkReserve = Math.min(maxWorkReserve, Math.max(MIN_WORK_RESERVE_TOKENS, rawOutputReserve + stepReserve))
  const windowCap = Math.min(effectiveWindow, Math.max(MIN_HANDOFF_TOKENS, Math.floor(effectiveWindow * 0.25)))
  const handoffFloor = Math.min(maxCap, windowCap, MIN_HANDOFF_FLOOR_TOKENS)
  const freshHeadroom = Math.max(
    0,
    effectiveWindow - runtimeStaticOverhead.tokens - currentTurnInputTokens - freshWorkReserve
  )
  // Keep a non-zero fresh floor so conservative estimates never silently settle an unseeded context as delivered.
  const freshBudget = Math.min(maxCap, windowCap, Math.max(handoffFloor, freshHeadroom))

  if (input.mode === 'fresh') {
    return {
      mode: 'fresh',
      tokenBudget: freshBudget,
      effectiveWindow,
      freshHeadroom,
      runtimeStaticOverhead,
      currentTurnInputTokens,
      workReserve: freshWorkReserve
    }
  }

  // Delta mode: prefer live ThreadContextUsage.free, then ThreadContextUsage.used / legacy nativeUsage.usedTokens.
  const deltaFloor = handoffFloor
  const freeTokens = input.contextUsage?.free?.tokens
  const usedTokens = input.contextUsage?.used?.tokens ?? input.nativeUsage?.usedTokens

  if (!isNonNegativeFinite(freeTokens) && !isNonNegativeFinite(usedTokens)) {
    const unknownDeltaHeadroom = Math.max(
      0,
      effectiveWindow - runtimeStaticOverhead.tokens - currentTurnInputTokens - freshWorkReserve
    )
    return {
      mode: 'fit-delta',
      tokenBudget: Math.min(maxCap, windowCap, Math.max(deltaFloor, Math.floor(unknownDeltaHeadroom * 0.5))),
      effectiveWindow,
      deltaHeadroom: unknownDeltaHeadroom,
      freshHeadroom,
      runtimeStaticOverhead,
      currentTurnInputTokens,
      workReserve: freshWorkReserve
    }
  }

  let deltaHeadroom: number
  let deltaWorkReserve: number
  if (isNonNegativeFinite(freeTokens)) {
    // ThreadContextUsage.free already subtracts used (including static overhead), reserved buffer, and outputReservation.
    deltaWorkReserve = stepReserve
    deltaHeadroom = Math.max(0, freeTokens - currentTurnInputTokens - stepReserve)
  } else {
    // ThreadContextUsage.used / nativeUsage.usedTokens already includes runtimeStaticOverhead; never subtract it twice.
    const reservedTokens = input.contextUsage?.reserved?.tokens
    const bufferReserve = isNonNegativeFinite(reservedTokens) ? reservedTokens : 0
    deltaWorkReserve = Math.min(
      maxWorkReserve,
      Math.max(MIN_WORK_RESERVE_TOKENS, bufferReserve + rawOutputReserve + stepReserve)
    )
    deltaHeadroom = Math.max(0, effectiveWindow - usedTokens! - currentTurnInputTokens - deltaWorkReserve)
  }

  // Keep a non-zero delta floor so conservative estimates never silently drop undelivered turns.
  const existingThreadBudget = Math.min(maxCap, windowCap, Math.max(deltaFloor, Math.floor(deltaHeadroom * 0.5)))

  if (deltaHeadroom < MIN_USEFUL_DELTA_TOKENS && freshHeadroom > deltaHeadroom) {
    return {
      mode: 'rollover-fresh',
      tokenBudget: freshBudget,
      existingThreadBudget,
      effectiveWindow,
      deltaHeadroom,
      freshHeadroom,
      runtimeStaticOverhead,
      currentTurnInputTokens,
      workReserve: freshWorkReserve
    }
  }

  return {
    mode: 'fit-delta',
    tokenBudget: existingThreadBudget,
    effectiveWindow,
    deltaHeadroom,
    freshHeadroom,
    runtimeStaticOverhead,
    currentTurnInputTokens,
    workReserve: deltaWorkReserve
  }
}
