import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { hermesCli } from '@cherrystudio/agent-runtime-hermes-acp/cli'
import { loggerService } from '@logger'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isWin } from '@main/core/platform'
import { t } from '@main/i18n'
import { getHermesHome } from '@main/services/localRuntime'
import { getRawShellEnv, refreshShellEnv } from '@main/utils/shellEnv'
import type { HermesDashboardStartFailureReason, HermesDashboardStatus } from '@shared/ipc/schemas/hermesDashboard'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { redactSecretText } from '@shared/utils/redaction'

import { availableWebPort, LocalWebProcess, pollWebPage } from './process'

const logger = loggerService.withContext('HermesDashboardService')

const DASHBOARD_HOST = '127.0.0.1'
const HEALTH_PROBE_TIMEOUT_MS = 2_000
const HEALTH_PROBE_INTERVAL_MS = 250
const DIAGNOSTIC_LIMIT = 2_000

interface HermesDashboardRuntime {
  env: NodeJS.ProcessEnv
  executablePath: string
  home: AbsoluteFilePath
}

class HermesDashboardStartError extends Error {
  constructor(
    readonly reason: HermesDashboardStartFailureReason,
    message: string
  ) {
    super(message)
    this.name = 'HermesDashboardStartError'
  }
}

@Injectable('HermesDashboardService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['ProcessManager'])
export class HermesDashboardService extends BaseService {
  private readonly web = new LocalWebProcess('hermes-dashboard', 'Hermes Dashboard')
  private status: HermesDashboardStatus = 'stopped'
  private url: string | undefined

  protected onInit(): void {
    this.web.closing = false
    application.get('CacheService').setShared('feature.hermes_dashboard.status', this.getStatus())
  }

  protected async onStop(): Promise<void> {
    this.web.closing = true
    await this.stop()
  }

  getStatus(): { status: HermesDashboardStatus; url?: string } {
    return { status: this.status, ...(this.url ? { url: this.url } : {}) }
  }

  isRunning(): boolean {
    return this.web.starting || !!this.web.child
  }

  /** Serializes native Hermes config mutations with the Dashboard lifecycle. */
  async writeConfigFiles<T>(write: () => Promise<T>): Promise<T> {
    return this.web.mutex.runExclusive(async () => {
      if (this.web.child) {
        throw new Error(t('code_cli.config.service_running', { tool: 'Hermes' }))
      }
      return write()
    })
  }

  async start(): Promise<
    { success: true; url: string } | { success: false; reason: HermesDashboardStartFailureReason; message: string }
  > {
    try {
      const url = await this.web.runStart(async (signal) => {
        if (this.web.child && this.status === 'running' && this.url) return this.url

        let lease: Disposable | undefined
        try {
          await this.web.stopChild()
          signal.throwIfAborted()
          lease = application.get('LocalAgentInstallService').acquirePresetLaunchLease(hermesCli.id)
          this.updateStatus('starting')
          const runtime = await this.resolveRuntime()
          signal.throwIfAborted()
          const port = await availableWebPort()
          const url = `http://${DASHBOARD_HOST}:${port}`
          await this.web.launch(signal, {
            command: runtime.executablePath,
            args: ['dashboard', '--host', DASHBOARD_HOST, '--port', String(port), '--no-open'],
            env: runtime.env,
            ready: (_, probe) =>
              pollWebPage(
                probe,
                async () => {
                  try {
                    await assertDashboardReady(url, runtime.home, probe)
                    return url
                  } catch (error) {
                    // The configured home cannot change during this launch.
                    if (error instanceof HermesHomeMismatchError) throw error
                    return undefined
                  }
                },
                HEALTH_PROBE_INTERVAL_MS
              ),
            startupError: (diagnostic) => {
              const message = sanitizeDiagnostic(diagnostic)
              return isMissingDashboardDependencyDiagnostic(diagnostic)
                ? new HermesDashboardStartError('dashboard_dependencies_missing', message)
                : new Error(message)
            },
            onError: (error, current) => {
              if (current && this.status === 'running') this.updateStatus('error')
              logger.warn('Managed Hermes Dashboard process error', { message: sanitizeDiagnostic(error.message) })
            },
            onExit: (stopping, code, signal) => {
              if (stopping) return
              this.updateStatus('error')
              logger.warn('Managed Hermes Dashboard process exited unexpectedly', { code, signal })
            }
          })
          this.updateStatus('running', url)
          return url
        } catch (error) {
          this.updateStatus('error')
          throw error
        } finally {
          lease?.dispose()
        }
      })
      return { success: true, url }
    } catch (error) {
      const message = sanitizeDiagnostic(error instanceof Error ? error.message : 'Failed to start Hermes Dashboard')
      return { success: false, reason: getStartFailureReason(error, message), message }
    }
  }

  async stop(): Promise<void> {
    await this.web.runStop(async () => {
      try {
        await this.web.stopChild()
        this.updateStatus('stopped')
      } catch (error) {
        this.updateStatus('error')
        throw error
      }
    })
  }

  private async resolveRuntime(): Promise<HermesDashboardRuntime> {
    const snapshot = (await application.get('BinaryManager').getToolSnapshots(['hermes'])).hermes
    if (snapshot.availability.source === 'none') {
      throw new HermesDashboardStartError('not_installed', 'Hermes is not installed')
    }
    const env = snapshot.availability.source === 'system' ? await getRawShellEnv() : await refreshShellEnv()
    const home = await getHermesHome()
    // Pin the Dashboard to the same home config writes target, so it reads what
    // Cherry wrote regardless of how Hermes would resolve its default.
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'hermes_home') delete env[key]
    }
    env.HERMES_HOME = home
    return { env, executablePath: AbsoluteFilePathSchema.parse(snapshot.availability.path), home }
  }

  private updateStatus(status: HermesDashboardStatus, url?: string): void {
    this.status = status
    this.url = url
    application.get('CacheService').setShared('feature.hermes_dashboard.status', this.getStatus())
  }
}

class HermesHomeMismatchError extends Error {}

async function assertDashboardReady(url: string, expectedHome: AbsoluteFilePath, signal: AbortSignal): Promise<void> {
  const response = await fetch(`${url}/api/status`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS)])
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Hermes Dashboard returned HTTP ${response.status}`)
  }
  // A foreign process can grab the freshly-freed port first; body shape + home check
  // filter accidental squatters but cannot prove the responder is our child process.
  const body = await response.json().catch(() => null)
  if (!isHermesStatusBody(body)) {
    throw new Error('Hermes Dashboard health endpoint returned an unrecognized response')
  }
  const reportedHome = normalizeHome(body.hermes_home)
  if (reportedHome === normalizeHome(expectedHome)) return
  // Symlink aliases only (macOS /tmp, /var): realpath the trusted pin — never the
  // reported string, and only off the fast path (network homes can hang realpath).
  const pinnedCanonicalHome = normalizeHome(await realpath(expectedHome).catch(() => expectedHome))
  if (reportedHome !== pinnedCanonicalHome) {
    throw new HermesHomeMismatchError(
      `Hermes Dashboard is using a different configuration home (reported ${body.hermes_home}, expected ${expectedHome})`
    )
  }
}

/** Lexical normalization only: resolve, plus Windows separator and casing folding. */
function normalizeHome(value: string): string {
  // path.win32 keeps the Windows normalization testable from POSIX hosts.
  const resolved = (isWin ? path.win32 : path).resolve(value)
  return isWin ? resolved.toLowerCase() : resolved
}

function isHermesStatusBody(body: unknown): body is { hermes_home: string; gateway_running: unknown } {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as Record<string, unknown>).hermes_home === 'string' &&
    'gateway_running' in body
  )
}

function sanitizeDiagnostic(value: string): string {
  return redactSecretText(value).slice(0, DIAGNOSTIC_LIMIT)
}

function getStartFailureReason(error: unknown, message: string): HermesDashboardStartFailureReason {
  if (error instanceof HermesDashboardStartError) return error.reason
  if (/dashboard startup was cancelled|unavailable during application shutdown/i.test(message)) return 'cancelled'
  return 'startup_failed'
}

function isMissingDashboardDependencyDiagnostic(value: string): boolean {
  return /web ui requires\b.*\bfastapi\b.*\buvicorn\b/i.test(value)
}
