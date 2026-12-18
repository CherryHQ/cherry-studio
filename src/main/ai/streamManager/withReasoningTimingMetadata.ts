/**
 * withReasoningTimingMetadata.ts
 *
 * This module stabilizes the reasoning thinking time by calculating it before the stream
 * is split into broadcast (live renderer) and accumulated branches.
 *
 * Load-bearing Invariants:
 * 1. Must run before pipeStreamLoop's tee() so both broadcast chunks and the AI SDK accumulator
 *    receive the same performance.now() delta (preventing post-refresh value mismatch).
 * 2. The transform preserves provider metadata from reasoning-start AND reasoning-delta chunks
 *    when writing metadata onto reasoning-end. The AI SDK accumulator overwrites (not merges)
 *    the reasoning part's metadata on end:
 *      reasoningPart.providerMetadata = chunk.providerMetadata ?? reasoningPart.providerMetadata
 *    Without this re-merge, start-only metadata (e.g. claude-code.parentToolCallId) and
 *    delta-only metadata (e.g. anthropic.signature, which arrives on an empty-delta
 *    reasoning-delta) are dropped from the final persisted message — a lost signature then makes
 *    convertToAnthropicMessages silently drop the whole thinking block from follow-up requests.
 */

import type { ProviderMetadata, UIMessageChunk } from 'ai'

import { loggerService } from '@logger'
import { type CherryReasoningMeta, CherryReasoningMetaSchema } from '@shared/data/types/uiParts'

const logger = loggerService.withContext('withReasoningTimingMetadata')

export function withReasoningTimingMetadata(stream: ReadableStream<UIMessageChunk>): ReadableStream<UIMessageChunk> {
  const reasoningById = new Map<
    string,
    { startedAt: number; epochStartedAt: number; providerMetadata?: ProviderMetadata }
  >()

  return stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        if (chunk.type === 'reasoning-start') {
          if (reasoningById.has(chunk.id)) {
            logger.debug('reasoning-start received for an id that was never ended; overwriting timing', {
              id: chunk.id
            })
          }
          const epochNow = Date.now()
          reasoningById.set(chunk.id, {
            startedAt: performance.now(),
            epochStartedAt: epochNow,
            providerMetadata: toProviderMetadata(chunk.providerMetadata)
          })
          controller.enqueue(withChunkCherryMeta(chunk, { startedAt: epochNow }))
          return
        }

        if (chunk.type === 'reasoning-delta') {
          const deltaMetadata = toProviderMetadata(chunk.providerMetadata)
          if (deltaMetadata) {
            const reasoning = reasoningById.get(chunk.id)
            if (reasoning) {
              reasoning.providerMetadata = mergeProviderMetadata(reasoning.providerMetadata, deltaMetadata)
            }
          }
          controller.enqueue(chunk)
          return
        }

        if (chunk.type === 'reasoning-end') {
          const reasoning = reasoningById.get(chunk.id)
          if (reasoning) {
            reasoningById.delete(chunk.id)
            const thinkingMs = Math.round(performance.now() - reasoning.startedAt)

            controller.enqueue(
              withChunkCherryMeta(
                chunk,
                {
                  startedAt: reasoning.epochStartedAt,
                  thinkingMs
                },
                reasoning.providerMetadata
              )
            )
            return
          }
          logger.debug('reasoning-end received with no matching reasoning-start; passing through', { id: chunk.id })
        }

        controller.enqueue(chunk)
      }
    })
  )
}

function withChunkCherryMeta<C extends UIMessageChunk>(
  chunk: C,
  patch: CherryReasoningMeta,
  startProviderMetadata?: ProviderMetadata
): C {
  const parsed = CherryReasoningMetaSchema.safeParse(patch)
  if (!parsed.success) {
    logger.warn('Failed to parse reasoning timing metadata chunk, falling back to empty patch', {
      issues: parsed.error.issues.length
    })
  }
  const cleanPatch = parsed.success ? parsed.data : {}

  const endMeta = 'providerMetadata' in chunk ? toProviderMetadata(chunk.providerMetadata) : undefined
  const merged = mergeProviderMetadata(startProviderMetadata, endMeta)
  const mergedCherry = isRecord(merged?.cherry) ? merged.cherry : {}

  return {
    ...chunk,
    providerMetadata: {
      ...merged,
      cherry: {
        ...mergedCherry,
        ...cleanPatch
      }
    }
  }
}

function mergeProviderMetadata(
  base: ProviderMetadata | undefined,
  incoming: ProviderMetadata | undefined
): ProviderMetadata | undefined {
  if (!base) return incoming
  if (!incoming) return base

  const merged: ProviderMetadata = {}
  for (const [provider, fields] of Object.entries(base)) {
    merged[provider] = isRecord(fields) ? { ...fields } : fields
  }
  for (const [provider, fields] of Object.entries(incoming)) {
    if (!isRecord(fields)) {
      if (fields !== undefined) merged[provider] = fields
      continue
    }
    const existing = merged[provider]
    const nextFields: Record<string, unknown> = isRecord(existing) ? { ...existing } : {}
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        nextFields[key] = value
      }
    }
    merged[provider] = nextFields as ProviderMetadata[string]
  }
  return merged
}

function toProviderMetadata(value: unknown): ProviderMetadata | undefined {
  return isRecord(value) ? (value as ProviderMetadata) : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
