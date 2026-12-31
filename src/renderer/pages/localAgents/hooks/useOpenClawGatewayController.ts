import { useCallback, useState, type Dispatch, type SetStateAction } from 'react'
import { useTranslation } from 'react-i18next'

import { useSharedCacheValue } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { useMiniAppPopup } from '@renderer/hooks/useMiniAppPopup'
import { ipcApi } from '@renderer/ipc'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
import { resolveLaunchModelId } from '@renderer/services/cliConfig'
import { loggerService } from '@renderer/services/LoggerService'
import { toast } from '@renderer/services/toast'
import { cliTabIcon } from '@renderer/utils/tabIcons'
import type { CliProviderConfig } from '@shared/data/preference/preferenceTypes'
import type { Provider } from '@shared/data/types/provider'
import { CodeCli, isApiGatewayProviderId } from '@shared/types/codeCli'
import { redactEmbeddedUrls, redactSecretText, redactSecretTokens } from '@shared/utils/redaction'

import { useManagedToolStatus } from './useManagedToolStatus'

const logger = loggerService.withContext('useOpenClawGatewayController')

export type OpenClawStartupError = {
  operation: StartupOperation
  message: string
  /** A thrown failure with the same redaction as `message`, kept for Details. */
  cause?: { name: string; message: string; stack?: string }
}
export type OpenClawStartupErrorState = readonly [
  OpenClawStartupError | null,
  Dispatch<SetStateAction<OpenClawStartupError | null>>
]

interface UseOpenClawGatewayControllerOptions {
  selectedCliTool: CodeCli
  /** Page-scoped owner for the retained startup error; falls back to local state when omitted. */
  startupErrorState?: OpenClawStartupErrorState
  openClawVersion?: string
  enabledProvider?: Provider
  currentProviderConfig?: CliProviderConfig | null
  upsertProviderConfig: (
    providerId: string,
    partial: Pick<CliProviderConfig, 'modelId'> & Partial<CliProviderConfig>
  ) => Promise<string>
  setCurrentProvider: (providerId: string | null) => Promise<void>
}

export type StartupOperation = 'Sync OpenClaw configuration' | 'Start OpenClaw gateway' | 'Open OpenClaw dashboard'

const redactStartupText = (text: string) => redactSecretTokens(redactSecretText(redactEmbeddedUrls(text)))

function startupErrorFrom(operation: StartupOperation, thrown: unknown): OpenClawStartupError {
  const message = redactStartupText(thrown instanceof Error ? thrown.message : String(thrown))
  if (!(thrown instanceof Error)) return { operation, message }
  const stack = thrown.stack ? redactStartupText(thrown.stack) : undefined
  return { operation, message, cause: { name: thrown.name, message, stack } }
}

interface OpenClawGatewayController {
  canStop: boolean
  launching: boolean
  running: boolean
  starting: boolean
  stopping: boolean
  onLaunch: () => Promise<void>
  onStop: () => Promise<void>
  startupError: OpenClawStartupError | null
  onOpenDashboard: () => Promise<void>
  onCopyStartupError: () => Promise<void>
  onDismissStartupError: () => void
}

export function useOpenClawGatewayController({
  selectedCliTool,
  openClawVersion,
  startupErrorState,
  enabledProvider,
  currentProviderConfig,
  upsertProviderConfig,
  setCurrentProvider
}: UseOpenClawGatewayControllerOptions): OpenClawGatewayController {
  const { t } = useTranslation()
  const { openSmartMiniApp } = useMiniAppPopup()
  const [gatewayPort] = usePreference('feature.openclaw.gateway_port')
  const isOpenClawTool = selectedCliTool === CodeCli.OPENCLAW
  // Status comes from main-pushed events (single source of truth); only the local
  // launching/stopping intents live here, covering the gap until events arrive.
  const { status } = useManagedToolStatus('openclaw', isOpenClawTool)
  const owned = useSharedCacheValue('feature.openclaw.gateway_owned')
  const [launching, setLaunching] = useState(false)
  const [stopping, setStopping] = useState(false)
  const localStartupErrorState = useState<OpenClawStartupError | null>(null)
  const [startupError, setStartupError] = startupErrorState ?? localStartupErrorState

  const openDashboard = useCallback(async () => {
    const dashboardUrl = await ipcApi.request('openclaw.get_dashboard_url')
    const url = new URL(dashboardUrl)
    // A per-open revision makes equal dashboard URLs observable through the
    // cross-window transient descriptor registry after a gateway restart.
    url.searchParams.set('cherry_navigation_revision', String(Date.now()))
    openSmartMiniApp({
      appId: 'openclaw-dashboard',
      name: 'OpenClaw',
      url: url.toString(),
      logo: cliTabIcon(CodeCli.OPENCLAW)
    })
  }, [openSmartMiniApp])

  const handleLaunch = useCallback(async () => {
    const parsedModelId = await resolveLaunchModelId({
      enabledProvider,
      currentProviderConfig,
      upsertProviderConfig,
      setCurrentProvider,
      errorToastKey: 'openclaw.error.select_provider_model',
      logLabel: 'Invalid OpenClaw model id configured'
    })
    if (!parsedModelId) return

    let operation: StartupOperation = 'Sync OpenClaw configuration'
    try {
      setLaunching(true)
      const syncResult = await ipcApi.request('openclaw.sync_config', {
        uniqueModelId: parsedModelId.uniqueModelId,
        port: gatewayPort,
        ...(enabledProvider && isApiGatewayProviderId(enabledProvider.id) && { viaGateway: true })
      })
      if (!syncResult.success) {
        setStartupError({ operation, message: redactStartupText(syncResult.message) })
        return
      }

      operation = 'Start OpenClaw gateway'
      const startResult = await ipcApi.request('openclaw.start_gateway', { port: gatewayPort })
      if (!startResult.success) {
        setStartupError({ operation, message: redactStartupText(startResult.message) })
        return
      }
    } catch (err) {
      logger.error('Failed to launch OpenClaw dashboard:', err as Error)
      setStartupError(startupErrorFrom(operation, err))
    } finally {
      setLaunching(false)
    }
  }, [currentProviderConfig, enabledProvider, gatewayPort, setCurrentProvider, setStartupError, upsertProviderConfig])

  const handleCopyStartupError = useCallback(async () => {
    if (!startupError) return

    const appVersion = await ipcApi
      .request('app.get_info')
      .then(({ version }) => version)
      .catch(() => 'unknown')
    // A system-installed OpenClaw has no version in the binary snapshot, so ask the
    // service (it runs `--version`) rather than reporting "unknown" for a working install.
    const resolvedOpenClawVersion =
      openClawVersion ?? (await ipcApi.request('openclaw.get_version').catch(() => undefined))
    const details = [
      `Operation: ${startupError.operation}`,
      `Error: ${startupError.message}`,
      `Cherry Studio version: ${appVersion}`,
      `OpenClaw version: ${resolvedOpenClawVersion ?? 'unknown'}`
    ].join('\n')

    try {
      await navigator.clipboard.writeText(redactStartupText(details))
      toast.success(t('common.copied'))
    } catch {
      toast.error(t('common.copy_failed'))
    }
  }, [openClawVersion, startupError, t])

  const handleDismissStartupError = useCallback(() => setStartupError(null), [setStartupError])

  const handleStop = useCallback(async () => {
    try {
      setStopping(true)
      const result = await ipcApi.request('openclaw.stop_gateway')
      if (!result.success) {
        const detail = result.message?.trim()
        toast.error({
          title: t('code.stop_failed'),
          description: detail,
          cause: detail ? { message: detail } : undefined,
          data: { source: 'code.openclaw', operation: 'openclaw.stop_gateway' }
        })
        return
      }
    } catch (err) {
      logger.error('Failed to stop OpenClaw gateway:', err as Error)
      toastAppError(t('code.stop_failed'), err, {
        source: 'code.openclaw',
        operation: 'openclaw.stop_gateway'
      })
    } finally {
      setStopping(false)
    }
  }, [t])

  const handleOpenDashboard = useCallback(async () => {
    let operation: StartupOperation = 'Start OpenClaw gateway'
    try {
      setLaunching(true)
      const result = await ipcApi.request('openclaw.start_gateway', { port: gatewayPort })
      if (!result.success) {
        setStartupError({ operation, message: redactStartupText(result.message) })
        return
      }
      operation = 'Open OpenClaw dashboard'
      await openDashboard()
    } catch (err) {
      logger.error('Failed to open OpenClaw dashboard:', err as Error)
      setStartupError(startupErrorFrom(operation, err))
    } finally {
      setLaunching(false)
    }
  }, [gatewayPort, openDashboard, setStartupError])

  return {
    canStop: !!owned,
    launching,
    running: isOpenClawTool && status === 'running',
    starting: isOpenClawTool && status === 'starting',
    stopping,
    onLaunch: handleLaunch,
    onStop: handleStop,
    startupError,
    onOpenDashboard: handleOpenDashboard,
    onCopyStartupError: handleCopyStartupError,
    onDismissStartupError: handleDismissStartupError
  }
}
