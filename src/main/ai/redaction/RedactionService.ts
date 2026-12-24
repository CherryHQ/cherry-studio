import { application } from '@application'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { loggerService } from '@logger'
import {
  DEFAULT_REDACTION_SETTINGS,
  type RedactionLiveEvent,
  type RedactionRetentionDays,
  type RedactionSettings
} from '@shared/data/types/redaction'

import { redactTextWithSession, type RedactionHitSummary, SessionMapperRegistry } from './sessionMapper'
import type { RedactionDetector } from './types'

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
   * Runs session redaction under a time budget.
   * In `fail-open` mode (default), exceptions or slow executions return original
   * text and mark `degraded = true`. In `fail-closed` mode, throws RedactionBlockedError.
   */
  redactTextSafe(
    text: string,
    sessionId: string,
    settings: RedactionSettings,
    options: { timeoutMs?: number; extraDetectors?: readonly RedactionDetector[] } = {}
  ): { redactedText: string; hits: RedactionHitSummary[]; degraded: boolean; degradedReason: string | null } {
    const budgetMs = options.timeoutMs ?? 150
    const mapper = this.sessions.getOrCreate(sessionId)
    const startMs = performance.now()

    try {
      const result = redactTextWithSession(text, settings, mapper, options.extraDetectors)
      const elapsedMs = performance.now() - startMs
      if (elapsedMs > budgetMs) {
        logger.warn('Privacy redaction exceeded latency budget', {
          sessionId,
          elapsedMs: Math.round(elapsedMs),
          budgetMs
        })
      }
      return {
        redactedText: result.redactedText,
        hits: result.hits,
        degraded: false,
        degradedReason: null
      }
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
