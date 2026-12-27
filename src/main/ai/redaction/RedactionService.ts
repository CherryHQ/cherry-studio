import { application } from '@application'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { redactionEntryService } from '@data/services/RedactionEntryService'
import { loggerService } from '@logger'
import { mapNerLabelToRedactionCategory, type RedactionNerEntity } from '@main/ai/localModel'
import {
  DEFAULT_REDACTION_SETTINGS,
  REDACTION_PLACEHOLDER_RE,
  type RedactionLiveEvent,
  type RedactionPreferences,
  type RedactionRetentionDays,
  type RedactionSettings,
  RedactionWhitelistItemSchema
} from '@shared/data/types/redaction'
import type { InputFor } from '@shared/ipc/types'

import { filterLocalModelSpans } from './filters/localModelPostFilter'
import { RedactionBlockedError } from './RedactionBlockedError'
import { redactTextWithSession, type RedactionHitSummary, SessionMapperRegistry } from './sessionMapper'
import type { DetectedSpan, RedactionDetector } from './types'

export { RedactionBlockedError }

const logger = loggerService.withContext('RedactionService')

const LOCAL_PROVIDER_IDS = new Set(['ollama', 'lmstudio', 'local-llm', 'local_llm'])
const LOOPBACK_HOST_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i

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

type DetectionSettings = RedactionSettings & { entriesUnavailable?: true }

export class RedactionService {
  readonly sessions = new SessionMapperRegistry()

  getSettings(): DetectionSettings {
    let preferences: RedactionPreferences
    try {
      preferences = application.get('PreferenceService').get('feature.redaction.settings')
    } catch {
      return DEFAULT_REDACTION_SETTINGS
    }
    if (!preferences?.enabled) return { ...DEFAULT_REDACTION_SETTINGS, ...preferences }
    try {
      return { ...preferences, ...redactionEntryService.getEntries() }
    } catch {
      // Preserve the saved failure policy and built-in detectors when records cannot be read.
      return { ...preferences, customRules: [], whitelist: [], entriesUnavailable: true }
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
   * Skips disabled or unavailable models. Readiness errors, invalid results and inference
   * failures block in fail-closed mode or mark the request degraded while L1/L2 still run.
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
      let detector = options.detector
      if (!detector) {
        if (!application.isReady()) {
          return { spansByText: emptySpans, degraded: false, degradedReason: null }
        }
        const inferenceService = application.get('RedactionInferenceService')
        const ready = inferenceService.isModelReady()
        if (ready === false) {
          return { spansByText: emptySpans, degraded: false, degradedReason: null }
        }
        if (ready !== true) throw new Error('Invalid local redaction model readiness')
        detector = (batch, opts) => inferenceService.detectEntities(batch, opts)
      }

      const entitiesByText = await detector(nonEmptyTexts, { timeoutMs: options.timeoutMs ?? 150 })
      if (!Array.isArray(entitiesByText) || entitiesByText.length !== nonEmptyIndices.length) {
        throw new Error('Invalid local redaction batch')
      }
      const spansByText = texts.map(() => [] as DetectedSpan[])

      for (let idx = 0; idx < nonEmptyIndices.length; idx += 1) {
        const slotIndex = nonEmptyIndices[idx]
        const text = texts[slotIndex]
        const rawEntities = entitiesByText[idx]
        if (!Array.isArray(rawEntities)) throw new Error('Invalid local redaction batch item')
        const rawSpans: DetectedSpan[] = []
        for (const { start, end, value, label, score } of rawEntities) {
          const category = typeof label === 'string' ? mapNerLabelToRedactionCategory(label) : null
          if (
            typeof category !== 'string' ||
            !Number.isInteger(start) ||
            !Number.isInteger(end) ||
            start < 0 ||
            end <= start ||
            end > text.length ||
            value !== text.slice(start, end) ||
            !Number.isFinite(score) ||
            score < 0 ||
            score > 1
          ) {
            throw new Error('Invalid local redaction entity')
          }
          rawSpans.push({ start, end, value, layer: 'local_model', category, confidence: score })
        }
        spansByText[slotIndex] = filterLocalModelSpans(text, rawSpans)
      }

      return { spansByText, degraded: false, degradedReason: null }
    } catch (error) {
      // Readiness and inference errors can include private paths or input text.
      const reason =
        error instanceof Error && 'reason' in error && error.reason === 'timeout'
          ? 'Local redaction inference timed out'
          : 'Local redaction model failed'
      logger.warn(reason, { failureMode: settings.failureMode })
      if (settings.failureMode === 'fail-closed') {
        throw new RedactionBlockedError(reason)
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
      fieldDetectors?: ReadonlyMap<number, RedactionDetector>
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
    const regexDeadline =
      settings.layers.rules && settings.customRules.some((rule) => rule.enabled && rule.isRegex)
        ? performance.now() + (options.timeoutMs ?? 150)
        : undefined
    const results = texts.map((text, index) => {
      const l3Spans = l3.spansByText[index] ?? []
      const extraDetectors = [...(options.extraDetectors ?? [])]
      const fieldDetector = options.fieldDetectors?.get(index)
      if (fieldDetector) extraDetectors.push(fieldDetector)
      if (l3Spans.length > 0) extraDetectors.push(() => l3Spans)
      const res = this.redactTextSafe(text, sessionId, settings, {
        timeoutMs: options.timeoutMs,
        extraDetectors,
        regexDeadline,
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
    options: {
      timeoutMs?: number
      extraDetectors?: readonly RedactionDetector[]
      reserved?: ReadonlySet<string>
      regexDeadline?: number
    } = {}
  ): { redactedText: string; hits: RedactionHitSummary[]; degraded: boolean; degradedReason: string | null } {
    const budgetMs = options.timeoutMs ?? 150
    const mapper = this.sessions.getOrCreate(sessionId)
    const startMs = performance.now()

    try {
      let degradedReason: string | null = null
      const result = redactTextWithSession(text, settings, mapper, {
        ...options,
        regexDeadline: options.regexDeadline ?? startMs + budgetMs,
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

  async updateSettings(change: InputFor<'redaction.update_settings'>): Promise<void> {
    switch (change.action) {
      case 'addRule':
        return redactionEntryService.addRule(change.rule)
      case 'toggleRule':
        return redactionEntryService.toggleRule(change.id, change.enabled)
      case 'removeRule':
        return redactionEntryService.removeRule(change.id)
      case 'addWhitelistItem':
        return redactionEntryService.addWhitelistItem(change.value, change.note)
      case 'removeWhitelistItem':
        return redactionEntryService.removeWhitelistItem(change.id)
    }

    // PreferenceService updates its cache before awaiting notifications. Keep the read and write in one turn.
    const preferences = application.get('PreferenceService')
    const current = preferences.get('feature.redaction.settings')
    const save = (patch: Partial<RedactionPreferences>) =>
      preferences.set('feature.redaction.settings', { ...current, ...patch })

    switch (change.action) {
      case 'enabled':
      case 'failureMode':
      case 'retentionDays':
      case 'exemptLocalModels':
        return save({ [change.action]: change.value })
      case 'setLayer':
        return save({ layers: { ...current.layers, [change.layer]: change.enabled } })
      case 'setProviderExemption':
      case 'setModelExemption': {
        const isModel = change.action === 'setModelExemption'
        const key = isModel ? 'exemptModelIds' : 'exemptProviderIds'
        const id = isModel ? change.modelId : change.providerId
        const ids = current[key]
        if (ids.includes(id) === change.exempt) return
        return save({ [key]: change.exempt ? [...ids, id] : ids.filter((item) => item !== id) })
      }
    }
  }

  async whitelistByHash(valueHash: string, note?: string): Promise<boolean> {
    const value = RedactionWhitelistItemSchema.shape.value.safeParse(
      redactionAuditService.revealOriginalByHash(valueHash)?.trim()
    )
    if (!value.success) return false
    await this.updateSettings({ action: 'addWhitelistItem', value: value.data, note })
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
