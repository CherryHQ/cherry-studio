import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { redactionEntryService } from '@data/services/RedactionEntryService'
import { loggerService } from '@logger'
import {
  DEFAULT_REDACTION_SETTINGS,
  RedactionWhitelistItemSchema,
  type RedactionLiveEvent,
  type RedactionPreferences,
  type RedactionRetentionDays,
  type RedactionSettings,
  RedactionWhitelistItemSchema,
  validateCustomRulePattern
} from '@shared/data/types/redaction'
import type { InputFor } from '@shared/ipc/types'

import { RedactionBlockedError } from './RedactionBlockedError'
import { redactTextWithSession, type RedactionHitSummary, SessionMapperRegistry } from './sessionMapper'
import type { RedactionDetector } from './types'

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
   * Runs session redaction under a time budget.
   * In `fail-open` mode (default), exceptions or slow executions return original
   * text and mark `degraded = true`. In `fail-closed` mode, throws RedactionBlockedError.
   */
  redactTextSafe(
    text: string,
    sessionId: string,
    settings: DetectionSettings,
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
      if (settings.entriesUnavailable && settings.failureMode === 'fail-closed')
        throw new Error('Redaction entries unavailable')
      return {
        redactedText: result.redactedText,
        hits: result.hits,
        degraded: !!settings.entriesUnavailable,
        degradedReason: settings.entriesUnavailable ? 'Redaction entries unavailable' : null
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

  async updateSettings(change: InputFor<'redaction.update_settings'>): Promise<void> {
    // PreferenceService updates its cache before awaiting notifications. Keep the read and write in one turn.
    const preferences = application.get('PreferenceService')
    const current = preferences.get('feature.redaction.settings')
    const save = (patch: Partial<RedactionSettings>) =>
      preferences.set('feature.redaction.settings', { ...current, ...patch })

    switch (change.action) {
      case 'enabled':
      case 'failureMode':
      case 'retentionDays':
      case 'exemptLocalModels':
        return save({ [change.action]: change.value })
      case 'setLayer':
        return save({ layers: { ...current.layers, [change.layer]: change.enabled } })
      case 'addRule':
        if (validateCustomRulePattern(change.rule.pattern, change.rule.isRegex)) {
          throw new Error('Invalid redaction rule pattern')
        }
        return save({ customRules: [...current.customRules, { ...change.rule, id: `rule-${randomUUID()}` }] })
      case 'toggleRule':
        return save({
          customRules: current.customRules.map((rule) =>
            rule.id === change.id ? { ...rule, enabled: change.enabled } : rule
          )
        })
      case 'removeRule':
        return save({ customRules: current.customRules.filter((rule) => rule.id !== change.id) })
      case 'addWhitelistItem': {
        if (current.whitelist.some((item) => item.value === change.value)) return
        const note = change.note?.trim()
        const item = { id: `wl-${randomUUID()}`, value: change.value, ...(note ? { note } : {}), createdAt: Date.now() }
        return save({ whitelist: [...current.whitelist, item] })
      }
      case 'removeWhitelistItem':
        return save({ whitelist: current.whitelist.filter((item) => item.id !== change.id) })
      case 'setProviderExemption':
        return save({
          exemptProviderIds: change.exempt
            ? [...new Set([...current.exemptProviderIds, change.providerId])]
            : current.exemptProviderIds.filter((id) => id !== change.providerId)
        })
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
