import { app } from 'electron'

import { application } from '@application'
import { AnalyticsClient, type TokenUsageData } from '@cherrystudio/analytics-client'
import { loggerService } from '@logger'
import { createLatestReconciler, type LatestReconciler } from '@main/core/concurrency/latestReconciler'
import { type Activatable, BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { getPackageEdition } from '@main/utils/appEdition'
import { generateUserAgent, getClientId } from '@main/utils/systemInfo'

import { assignmentId, experimentOrigin, experimentAttributes, experimentHints, hasAnalyticsConsent } from './config'
import { OnboardingLoginExperiment } from './experiments/OnboardingLoginExperiment'

const logger = loggerService.withContext('AnalyticsService')

// Distinct name so the SDK retry classifier treats it as non-retriable.
class ConsentRevokedError extends Error {
  constructor() {
    super('Analytics consent revoked')
    this.name = 'ConsentRevokedError'
  }
}

@Injectable('AnalyticsService')
@ServicePhase(Phase.WhenReady)
export class AnalyticsService extends BaseService implements Activatable {
  private client: AnalyticsClient | null = null
  private experimentsReady = false
  readonly onboardingLogin = new OnboardingLoginExperiment(() => this.experiments)

  trackActivation() {
    this.observe('activated')
  }

  trackForeground() {
    this.observe('foreground')
  }

  private observe(kind: 'activated' | 'foreground') {
    this.onboardingLogin.track(kind)
    void this.experiments?.observe(kind).catch(() => logger.warn('Unable to record experiment event'))
  }

  get experiments() {
    return this.experimentsReady && this.desiredEnabled && this.isActivated ? this.client?.experiments : undefined
  }
  private revokeController: AbortController | null = null
  private hasTrackedAppLaunch = false
  /** Latest desired running state — requires both data collection and current policy consent. */
  private desiredEnabled = false
  /**
   * Converges the client's running state to `desiredEnabled`. It is the SOLE caller of
   * activate/deactivate, so transitions never run concurrently. Level-triggered against the ACTUAL
   * `isActivated` state and latest-wins: a re-enable that lands while the async `onDeactivate`
   * (`await client.destroy()`) is still in flight is honoured on the next pass instead of being
   * dropped by BaseService's shared `_activating` guard.
   */
  private readonly reconciler: LatestReconciler = createLatestReconciler<{ desired: boolean; actual: boolean }>({
    name: 'analytics',
    getSnapshot: () => ({ desired: this.desiredEnabled, actual: this.isActivated }),
    isSettled: ({ desired, actual }) => desired === actual,
    apply: async ({ desired }) => {
      if (desired) {
        await this.activate()
      } else {
        await this.deactivate()
      }
    }
  })

  private refreshDesiredEnabled(): void {
    const enabled = hasAnalyticsConsent()
    const revoke = this.desiredEnabled && !enabled
    this.desiredEnabled = enabled
    if (revoke) {
      this.onboardingLogin.revoke()
      if (this.experimentsReady) void this.client?.experiments.revoke()
    }
    this.reconciler.request()
  }

  protected async onInit() {
    // The reconciler is the sole driver of activate/deactivate (latest-wins): a re-enable that lands
    // while the async onDeactivate (`await client.destroy()`) is in flight must not be dropped by the
    // shared `_activating` guard. The reconciler holds no OS resources and is a construct-once field
    // that is NOT recreated on restart (`start()` re-runs `onInit`), so it is deliberately not
    // disposed — disposing it would permanently no-op `request()` after a stop→restart.
    const preferenceService = application.get('PreferenceService')
    const refreshDesiredEnabled = () => this.refreshDesiredEnabled()
    this.registerDisposable(
      preferenceService.subscribeChange('app.privacy.data_collection.enabled', refreshDesiredEnabled)
    )
    this.registerDisposable(preferenceService.subscribeChange('app.privacy.policy_version', refreshDesiredEnabled))
  }

  protected async onReady() {
    this.refreshDesiredEnabled()
    this.onboardingLogin.prefetch()
    await this.reconciler.flush()
  }

  // Preferences may have changed before the lifecycle reconciler has stopped the SDK.
  private get canSend(): boolean {
    return this.desiredEnabled && hasAnalyticsConsent()
  }

  async onActivate(): Promise<void> {
    if (!this.canSend) throw new ConsentRevokedError()
    const clientId = getClientId()

    const revokeController = new AbortController()
    this.revokeController = revokeController
    const revokedFetch: typeof fetch = async (input, init) => {
      if (revokeController.signal.aborted || !this.canSend) throw new ConsentRevokedError()
      try {
        return await globalThis.fetch(input, {
          ...init,
          signal: init?.signal ? AbortSignal.any([revokeController.signal, init.signal]) : revokeController.signal
        } as RequestInit)
      } catch (error) {
        if (revokeController.signal.aborted) throw new ConsentRevokedError()
        throw error
      }
    }

    this.client = new AnalyticsClient({
      baseUrl: experimentOrigin(),
      clientId,
      channel: 'cherry-studio',
      fetch: revokedFetch,
      onError: (error) => logger.error('Analytics error:', error),
      headers: {
        'User-Agent': generateUserAgent(),
        'X-App-Edition': getPackageEdition()
      }
    })

    try {
      this.client.experiments.init({
        project: 'cherrystudio',
        baseUrl: experimentOrigin(),
        assignmentId,
        staged: this.onboardingLogin,
        resume:
          !!application.get('PreferenceService').installationId('public') &&
          !application.get('DbService').createdProfile,
        notice: 'usage-v1',
        consented: () => !revokeController.signal.aborted && this.desiredEnabled && hasAnalyticsConsent(clientId),
        attributes: experimentAttributes(),
        hints: experimentHints
      })
      this.experimentsReady = true
    } catch {
      logger.warn('Experiment initialization failed, using default variants')
    }

    this.onboardingLogin.recordAdmission()
    if (!this.hasTrackedAppLaunch) {
      this.client.trackAppLaunch({
        version: app.getVersion(),
        os: process.platform
      })
      this.hasTrackedAppLaunch = true
    }

    logger.info('Analytics service activated')
  }

  async onDeactivate(): Promise<void> {
    this.experimentsReady = false
    if (this.client) {
      if (!this.desiredEnabled) {
        this.revokeController?.abort()
        try {
          const pending = this.client.getQueueSize()
          logger.info('Analytics queue discarded after consent revocation', { pending })
        } catch {
          logger.info('Analytics queue discarded after consent revocation')
        }
        await this.client.destroy({ flush: false })
      } else {
        await this.client.destroy()
      }
      this.client = null
    }
    this.revokeController = null
    logger.info('Analytics service deactivated')
  }

  public trackTokenUsage(data: TokenUsageData): void {
    if (!this.isActivated || !this.desiredEnabled || (data.input_tokens === 0 && data.output_tokens === 0)) return
    this.client!.trackTokenUsage(data)
  }

  public async trackAppUpdate(): Promise<void> {
    if (!this.client || !this.desiredEnabled) {
      return
    }

    await this.client.trackAppUpdate()
  }
}
