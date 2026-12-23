import { app } from 'electron'

import { application } from '@application'
import { AnalyticsClient, consentRecovery, type TokenUsageData } from '@cherrystudio/analytics-client'
import { loggerService } from '@logger'
import { createLatestReconciler, type LatestReconciler } from '@main/core/concurrency/latestReconciler'
import { type Activatable, BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { getPackageEdition } from '@main/utils/appEdition'
import { generateUserAgent, getClientId } from '@main/utils/systemInfo'

import { getCommunityConfigs } from '../communityConfig'
import { createExperimentOptions, hasAnalyticsConsent } from './config'
import { OnboardingLoginExperiment } from './experiments/OnboardingLoginExperiment'

const logger = loggerService.withContext('AnalyticsService')

// Distinct name so the SDK retry classifier treats it as non-retriable.
class ConsentRevokedError extends Error {
  constructor() {
    super('Analytics consent revoked')
    this.name = 'ConsentRevokedError'
  }
}

function linkSignals(first: AbortSignal, second?: AbortSignal | null): AbortSignal {
  if (!second) return first
  const anySignals = (AbortSignal as typeof AbortSignal & { any?: (s: AbortSignal[]) => AbortSignal }).any
  if (typeof anySignals === 'function') return anySignals.call(AbortSignal, [first, second])
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (first.aborted || second.aborted) abort()
  else {
    first.addEventListener('abort', abort, { once: true })
    second.addEventListener('abort', abort, { once: true })
  }
  return controller.signal
}

@Injectable('AnalyticsService')
@ServicePhase(Phase.WhenReady)
export class AnalyticsService extends BaseService implements Activatable {
  private client: AnalyticsClient | null = null
  private experimentsReady = false
  private readonly experimentOptions = createExperimentOptions()
  readonly onboardingLogin = new OnboardingLoginExperiment(this.experimentOptions.storage, () => this.experiments)

  private readonly recovery = consentRecovery(this.experimentOptions, this.onboardingLogin)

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
    const preferenceService = application.get('PreferenceService')
    this.desiredEnabled = hasAnalyticsConsent()
    void this.recovery.sync(this.desiredEnabled ? preferenceService.get('app.user.id') : null)
    this.reconciler.request()
  }

  protected async onInit() {
    this.registerDisposable(this.recovery.stop)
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
    if (this.canSend) {
      void Promise.resolve()
        .then(async () => {
          if (!this.onboardingLogin.pendingBinding('cherryin')) return
          const { resumeCherryInBinding } = await import('../oauth/runtime/providers/cherryin')
          await resumeCherryInBinding()
        })
        .catch(() => logger.warn('Pending CherryIN association unavailable'))
    }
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
          signal: linkSignals(revokeController.signal, init?.signal)
        } as RequestInit)
      } catch (error) {
        if (revokeController.signal.aborted) throw new ConsentRevokedError()
        throw error
      }
    }

    this.client = new AnalyticsClient({
      baseUrl: this.experimentOptions.baseUrl,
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
        ...this.experimentOptions,
        notice: 'usage-v1',
        consented: () =>
          this.canSend &&
          !revokeController.signal.aborted &&
          application.get('PreferenceService').get('app.user.id') === clientId,
        attributes: { platform: process.platform, version: app.getVersion() },
        hints: async () => (await getCommunityConfigs()).experiments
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
