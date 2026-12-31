import { application } from '@application'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'

const logger = loggerService.withContext('RedactionRetentionService')
const SWEEP_INTERVAL_MS = 60 * 60 * 1000

@Injectable('RedactionRetentionService')
@ServicePhase(Phase.WhenReady)
export class RedactionRetentionService extends BaseService {
  protected onReady(): void {
    const preferences = application.get('PreferenceService')
    const sweep = () => {
      try {
        redactionAuditService.cleanupExpired(preferences.get('feature.redaction.settings').retentionDays)
      } catch (error) {
        logger.error('Failed to remove expired redaction audits', error as Error)
      }
    }

    sweep()
    this.registerInterval(sweep, SWEEP_INTERVAL_MS)
    this.registerDisposable(
      preferences.subscribeChange('feature.redaction.settings', (current, previous) => {
        if (current.retentionDays !== previous?.retentionDays) sweep()
      })
    )
    redactionAuditService.scrubConnectionPreviews()
  }
}
