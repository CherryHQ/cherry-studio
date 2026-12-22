import { app } from 'electron'

import { application } from '@application'
import type { AnalyticsClient, TokenUsageData } from '@cherrystudio/analytics-client'
import { loggerService } from '@logger'
import { createLatestReconciler, type LatestReconciler } from '@main/core/concurrency/latestReconciler'
import { type Activatable, BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { getPackageEdition } from '@main/utils/appEdition'
import { isDataCollectionConsented } from '@main/utils/privacyConsent'
import { generateUserAgent, getClientId } from '@main/utils/systemInfo'
import { APP_NAME } from '@shared/utils/constants'

import { getCommunityConfigs } from './communityConfig'
import { ExperimentFiles } from './experiments/ExperimentFiles'
import type { ExperimentTransport } from './experiments/ExperimentSession'
import { LoginExperiment } from './LoginExperiment'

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

// Keep 1.4 installations working until the 1.5 package is published.
interface ExperimentModule extends ExperimentTransport {
  init(options: {
    project: string
    notice: string
    consented: () => boolean
    storage: ExperimentFiles
    attributes: { platform: string; version: string }
    hints: () => Promise<unknown>
  }): void
  decide(name: string): Promise<{ variant: 'A' | 'B' | 'outside'; payload: Record<string, unknown> }>
  get: ExperimentModule['decide']
  decideMany(names: string[]): Promise<Record<string, Awaited<ReturnType<ExperimentModule['decide']>>>>
  expose(name: string): Promise<void>
  track(name: string, kind: string): Promise<void>
}

@Injectable('AnalyticsService')
@ServicePhase(Phase.WhenReady)
export class AnalyticsService extends BaseService implements Activatable {
  readonly loginExperiment = new LoginExperiment(() => this.experiments)
  private client: (AnalyticsClient & { experiments?: ExperimentModule }) | null = null
  private readonly files = new ExperimentFiles(() => application.getPath('app.userdata', 'experiments-v1.json'))

  get experiments() {
    return this.desiredEnabled && this.isActivated ? this.client?.experiments : undefined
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
    this.desiredEnabled = isDataCollectionConsented(
      preferenceService.get('app.privacy.data_collection.enabled'),
      preferenceService.get('app.privacy.policy_version')
    )
    this.loginExperiment.syncConsent(this.desiredEnabled)
    void this.files
      .sync(this.desiredEnabled ? preferenceService.get('app.user.id') : null)
      .catch(() => logger.warn('Could not sync experiment consent'))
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
    this.loginExperiment.prefetch()
    await this.reconciler.flush()
  }

  async onActivate(): Promise<void> {
    const clientId = getClientId()
    const { AnalyticsClient } = await import('@cherrystudio/analytics-client')

    const revokeController = new AbortController()
    this.revokeController = revokeController
    const revokedFetch: typeof fetch = async (input, init) => {
      if (revokeController.signal.aborted) throw new ConsentRevokedError()
      if (
        !app.isPackaged &&
        typeof input === 'string' &&
        (input.startsWith('https://analytics.cherry-ai.com/api/experiments/') ||
          input.startsWith('https://analytics.cherry-ai.com/api/events?experiment_id='))
      ) {
        input = input.replace('https://analytics.cherry-ai.com', 'http://127.0.0.1:39843')
      }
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
      clientId,
      channel: 'cherry-studio',
      fetch: revokedFetch,
      onError: (error) => logger.error('Analytics error:', error),
      headers: {
        'User-Agent': generateUserAgent(),
        'Client-Id': clientId,
        'App-Name': APP_NAME,
        'App-Version': `v${app.getVersion()}`,
        'X-App-Edition': getPackageEdition(),
        OS: process.platform
      }
    })

    this.client.experiments?.init({
      project: 'cherrystudio',
      notice: 'usage-v1',
      consented: () =>
        this.desiredEnabled &&
        !revokeController.signal.aborted &&
        application.get('PreferenceService').get('app.user.id') === clientId,
      storage: this.files,
      attributes: { platform: process.platform, version: app.getVersion() },
      hints: async () => (await getCommunityConfigs()).experiments
    })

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
