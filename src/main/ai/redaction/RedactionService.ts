import { application } from '@application'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { loggerService } from '@logger'
import { mapNerLabelToRedactionCategory, type RedactionNerEntity } from '@main/ai/localModel'
import {
  DEFAULT_REDACTION_SETTINGS,
  REDACTION_PLACEHOLDER_RE,
  type RedactionLiveEvent,
  type RedactionRetentionDays,
  type RedactionSettings
} from '@shared/data/types/redaction'

import { filterLocalModelSpans } from './filters/localModelPostFilter'
import { redactTextWithSession, type RedactionHitSummary, SessionMapperRegistry } from './sessionMapper'
import type { DetectedSpan, RedactionDetector } from './types'

const logger = loggerService.withContext('RedactionService')

const LOCAL_PROVIDER_IDS = new Set(['ollama', 'lmstudio', 'local-llm', 'local_llm'])
const LOOPBACK_HOST_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i

export class RedactionBlockedError extends Error {
  constructor(message = 'Request blocked by privacy redaction (fail-closed mode)') {
    super(message)
    this.name = 'RedactionBlockedError'
  }
}

export interface RedactionExemptionTarget {
  providerId?: string
  providerType?: string
  modelId?: string
  baseUrl?: string
  isLocalProvider?: boolean
}

export interface LocalModelBatchOptions {
  timeoutMs?: number
  detector?: (texts: string[], options: { timeoutMs: number }) => Promise<RedactionNerEntity[][]>
}

export interface LocalModelBatchResult {
  spansByText: DetectedSpan[][]
  degraded: boolean
  degradedReason: string | null
}

export class RedactionService {
  readonly sessions = new SessionMapperRegistry()

  getSettings(): RedactionSettings {
    try {
      if (!application.isReady()) return DEFAULT_REDACTION_SETTINGS
      return application.get('PreferenceService').get('feature.redaction.settings') ?? DEFAULT_REDACTION_SETTINGS
    } catch {
      return DEFAULT_REDACTION_SETTINGS
    }
  }

  isEnabled(): boolean {
    return this.getSettings().enabled === true
  }

  shouldExempt(target: RedactionExemptionTarget, settings: RedactionSettings = this.getSettings()): boolean {
    if (target.providerId && settings.exemptProviderIds.includes(target.providerId)) return true
    if (target.modelId && settings.exemptModelIds.includes(target.modelId)) return true

    if (settings.exemptLocalModels) {
      if (target.isLocalProvider) return true
      const providerKey = target.providerId?.toLowerCase() ?? ''
      const providerType = target.providerType?.toLowerCase() ?? ''
      if (LOCAL_PROVIDER_IDS.has(providerKey) || LOCAL_PROVIDER_IDS.has(providerType)) return true
      if (providerKey.startsWith('local-llm') || providerKey.startsWith('local_llm')) return true
      if (target.baseUrl && LOOPBACK_HOST_RE.test(target.baseUrl)) return true
    }

    return false
  }

  /**
   * Runs optional L3 local ONNX NER detection in one batched round-trip.
   * Silently skips when disabled or when the bundle is not downloaded. On timeout/error,
   * returns empty spans and `degraded = true` in fail-open mode so L1/L2 still protect the request.
   */
  async detectLocalModelSpansBatch(
    texts: readonly string[],
    settings: RedactionSettings,
    options: LocalModelBatchOptions = {}
  ): Promise<LocalModelBatchResult> {
    const emptySpans = texts.map(() => [] as DetectedSpan[])
    if (!settings.layers.localModel || texts.length === 0) {
      return { spansByText: emptySpans, degraded: false, degradedReason: null }
    }

    const timeoutMs = options.timeoutMs ?? 150
    let detector = options.detector

    if (!detector) {
      if (!application.isReady()) {
        return { spansByText: emptySpans, degraded: false, degradedReason: null }
      }
      try {
        const inferenceService = application.get('RedactionInferenceService')
        if (!inferenceService.isModelReady()) {
          return { spansByText: emptySpans, degraded: false, degradedReason: null }
        }
        detector = (batch, opts) => inferenceService.detectEntities(batch, opts)
      } catch {
        return { spansByText: emptySpans, degraded: false, degradedReason: null }
      }
    }

    const nonEmptyIndices: number[] = []
    const nonEmptyTexts: string[] = []
    for (let i = 0; i < texts.length; i += 1) {
      if (texts[i].trim().length > 0) {
        nonEmptyIndices.push(i)
        nonEmptyTexts.push(texts[i])
      }
    }
    if (nonEmptyTexts.length === 0) {
      return { spansByText: emptySpans, degraded: false, degradedReason: null }
    }

    try {
      const entitiesByText = await detector(nonEmptyTexts, { timeoutMs })
      const spansByText = texts.map(() => [] as DetectedSpan[])

      for (let idx = 0; idx < nonEmptyIndices.length; idx += 1) {
        const slotIndex = nonEmptyIndices[idx]
        const text = texts[slotIndex]
        const rawEntities = entitiesByText[idx] ?? []
        const rawSpans: DetectedSpan[] = []
        for (const entity of rawEntities) {
          const category = mapNerLabelToRedactionCategory(entity.label)
          if (!category) continue
          rawSpans.push({
            start: entity.start,
            end: entity.end,
            value: entity.value,
            layer: 'local_model',
            category,
            confidence: entity.score
          })
        }
        spansByText[slotIndex] = filterLocalModelSpans(text, rawSpans)
      }

      return { spansByText, degraded: false, degradedReason: null }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.warn('Local redaction NER model failed; falling back to L1/L2', {
        failureMode: settings.failureMode,
        error: reason
      })
      if (settings.failureMode === 'fail-closed') {
        throw new RedactionBlockedError(`Local redaction model failed: ${reason}`)
      }
      return {
        spansByText: emptySpans,
        degraded: true,
        degradedReason: reason
      }
    }
  }

  /** Batched redaction combining optional L3 NER spans with synchronous L1/L2 detectors. */
  async redactTextsSafe(
    texts: readonly string[],
    sessionId: string,
    settings: RedactionSettings,
    options: {
      timeoutMs?: number
      extraDetectors?: readonly RedactionDetector[]
      localModelDetector?: LocalModelBatchOptions['detector']
    } = {}
  ): Promise<{
    results: Array<{
      redactedText: string
      hits: RedactionHitSummary[]
      degraded: boolean
      degradedReason: string | null
    }>
    degraded: boolean
    degradedReason: string | null
  }> {
    const l3 = await this.detectLocalModelSpansBatch(texts, settings, {
      timeoutMs: options.timeoutMs,
      detector: options.localModelDetector
    })
    // A literal in a later message must not collide with a token allocated for an earlier one.
    const reserved = new Set(texts.flatMap((text) => text.match(REDACTION_PLACEHOLDER_RE) ?? []))
    const results = texts.map((text, index) => {
      const l3Spans = l3.spansByText[index] ?? []
      const extraDetectors =
        l3Spans.length > 0 ? [...(options.extraDetectors ?? []), () => l3Spans] : options.extraDetectors
      const res = this.redactTextSafe(text, sessionId, settings, {
        timeoutMs: options.timeoutMs,
        extraDetectors,
        reserved
      })
      return {
        ...res,
        degraded: res.degraded || l3.degraded,
        degradedReason: res.degradedReason ?? l3.degradedReason
      }
    })
    const degraded = results.some((r) => r.degraded)
    const degradedReason = results.find((r) => r.degradedReason !== null)?.degradedReason ?? l3.degradedReason
    return { results, degraded, degradedReason }
  }

  /**
   * Runs session redaction under a time budget.
   * Keep partial matches on budget exhaustion in fail-open mode. Fail-closed blocks the request.
   */
  redactTextSafe(
    text: string,
    sessionId: string,
    settings: RedactionSettings,
    options: { timeoutMs?: number; extraDetectors?: readonly RedactionDetector[]; reserved?: ReadonlySet<string> } = {}
  ): { redactedText: string; hits: RedactionHitSummary[]; degraded: boolean; degradedReason: string | null } {
    const budgetMs = options.timeoutMs ?? 150
    const mapper = this.sessions.getOrCreate(sessionId)
    const startMs = performance.now()

    try {
      let degradedReason: string | null = null
      const result = redactTextWithSession(text, settings, mapper, {
        ...options,
        onIncomplete: (reason) => {
          degradedReason = reason
        }
      })
      const elapsedMs = performance.now() - startMs
      if (elapsedMs > budgetMs) {
        degradedReason ??= 'Privacy redaction exceeded latency budget'
      }
      if (degradedReason && settings.failureMode === 'fail-closed') throw new Error(degradedReason)
      return { ...result, degraded: degradedReason !== null, degradedReason }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.warn('Privacy redaction failed', {
        sessionId,
        failureMode: settings.failureMode,
        error: reason
      })
      if (settings.failureMode === 'fail-closed') {
        throw new RedactionBlockedError(`Privacy redaction failed: ${reason}`)
      }
      return {
        redactedText: text,
        hits: [],
        degraded: true,
        degradedReason: reason
      }
    }
  }

  broadcastLiveEvent(event: RedactionLiveEvent): void {
    try {
      if (!application.isReady()) return
      application.get('IpcApiService').broadcast('redaction.live_event', event)
    } catch {
      // Live event delivery is best-effort and must never affect AI streams.
    }
  }

  revealValue(valueHash: string): string | null {
    return redactionAuditService.revealOriginalByHash(valueHash)
  }

  async whitelistByHash(valueHash: string, note?: string): Promise<boolean> {
    const original = redactionAuditService.revealOriginalByHash(valueHash)
    if (!original) return false

    const preferences = application.get('PreferenceService')
    const current = preferences.get('feature.redaction.settings') ?? DEFAULT_REDACTION_SETTINGS
    const normalized = original.trim()
    if (!normalized) return false
    if (current.whitelist.some((item) => item.value === normalized)) return true

    const next: RedactionSettings = {
      ...current,
      whitelist: [
        ...current.whitelist,
        {
          id: `wl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          value: normalized,
          ...(note ? { note } : {}),
          createdAt: Date.now()
        }
      ]
    }
    await preferences.set('feature.redaction.settings', next)
    return true
  }

  clearLogs(): number {
    this.sessions.clearAll()
    return redactionAuditService.clearAll()
  }

  cleanupExpired(retentionDays?: RedactionRetentionDays): number {
    const days = retentionDays ?? this.getSettings().retentionDays
    return redactionAuditService.cleanupExpired(days)
  }
}

export const redactionService = new RedactionService()
