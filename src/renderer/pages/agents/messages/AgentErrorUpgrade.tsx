import { Loader2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useLocalAgentVersion } from '@renderer/hooks/agent/useLocalAgentVersion'
import { ipcApi } from '@renderer/ipc'
import { loggerService } from '@renderer/services/LoggerService'
import { formatErrorMessage } from '@renderer/utils/error'
import type { LocalAgentInstallResult } from '@shared/ai/localAgent'

const installErrorKeys = {
  registry: 'local_agents.install_error.registry',
  unsupported: 'local_agents.install_error.unsupported',
  missing_runtime: 'local_agents.install_error.missing_runtime',
  managed_runtime: 'local_agents.install_error.managed_runtime',
  managed_executable: 'local_agents.install_error.managed_executable',
  incompatible_runtime: 'local_agents.install_error.incompatible_runtime',
  package_resolution: 'local_agents.install_error.package_resolution',
  failed: 'local_agents.install_error.failed',
  not_detected: 'local_agents.install_error.not_detected',
  stopping: 'local_agents.install_error.stopping'
} as const satisfies Record<Extract<LocalAgentInstallResult, { ok: false }>['reason'], string>

const logger = loggerService.withContext('AgentErrorUpgrade')

export function AgentErrorUpgrade({ agentId }: { agentId: string }) {
  const { t } = useTranslation()
  const { agent } = useAgent(agentId)
  const config = agent?.localRuntime
  const presetId = config?.presetId === 'codex' && config.enabled && !config.executableOverride ? 'codex' : undefined
  const [path, setPath] = useState<string>()
  const [upgrading, setUpgrading] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; message: string }>()
  const pending = useRef(false)
  const version = useLocalAgentVersion(presetId, path)
  const sharedInstallingAgents = useSharedCacheValue('feature.local_agent.installing')
  const sharedInstalling = presetId ? sharedInstallingAgents?.[presetId] : undefined
  const isUpgrading = upgrading || sharedInstalling !== undefined
  const targetVersion = sharedInstalling?.targetVersion ?? version?.latest

  useEffect(() => {
    if (!presetId) return
    let active = true
    void ipcApi.request('ai.local_agents.detect', {}).then(
      (detections) => {
        if (active) setPath(detections.find((entry) => entry.presetId === presetId)?.path)
      },
      (error) => logger.debug('Agent detection unavailable', { error })
    )
    return () => {
      active = false
    }
  }, [presetId])

  const upgrade = async () => {
    if (!presetId || !version?.canUpgrade || !version.latest || pending.current || sharedInstalling !== undefined)
      return
    pending.current = true
    setUpgrading(true)
    setResult(undefined)
    try {
      const response = await ipcApi.request('ai.local_agents.install', { presetId, targetVersion: version.latest })
      setResult({
        ok: response.ok,
        message: response.ok
          ? t('code.upgrade_success')
          : [t(installErrorKeys[response.reason], { manager: response.manager ?? '' }), response.detail]
              .filter(Boolean)
              .join('\n')
      })
    } catch (error) {
      setResult({ ok: false, message: formatErrorMessage(error) })
    } finally {
      pending.current = false
      setUpgrading(false)
    }
  }

  if (!presetId) return null
  return (
    <>
      {((isUpgrading && (targetVersion || sharedInstalling !== undefined)) ||
        (version?.canUpgrade && version.latest && !result?.ok)) && (
        <Button
          size="sm"
          variant="outline"
          disabled={isUpgrading}
          aria-busy={isUpgrading}
          onClick={(event) => {
            event.stopPropagation()
            void upgrade()
          }}>
          {isUpgrading && <Loader2 className="size-3.5 animate-spin" />}
          Codex CLI ·{' '}
          {isUpgrading
            ? targetVersion
              ? t('code.upgrading_to', { version: targetVersion })
              : t('local_agents.installing')
            : t('code.upgrade_to', { version: version?.latest })}
        </Button>
      )}
      {result && (
        <span role={result.ok ? 'status' : 'alert'} className="whitespace-pre-wrap text-xs">
          {result.message}
        </span>
      )}
    </>
  )
}
