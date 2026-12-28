import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useSharedCacheValue } from '@data/hooks/useCache'
import { AgentWebUiControl } from '@renderer/components/localAgent/AgentWebUiControl'
import { useHermesDashboardController } from '@renderer/hooks/agent/useHermesDashboardController'
import { useMiniAppPopup } from '@renderer/hooks/useMiniAppPopup'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cliTabIcon } from '@renderer/utils/tabIcons'
import { getLocalAgentCliToolId, LOCAL_AGENT_PRESETS, type LocalAgentConfiguration } from '@shared/ai/localAgent'
import { CodeCli } from '@shared/types/codeCli'
import { LOCAL_AGENT_WEB_UI_IDS, type LocalAgentWebUiId } from '@shared/types/managedTool'

import { CodeBuddyWebUiActions } from './CodeBuddyWebUiActions'

interface Props {
  config: LocalAgentConfiguration
  agentId?: string
  secondary?: boolean
  disabled: boolean
}

export function LocalAgentWebUiActions(props: Props) {
  if (props.config.presetId === 'codebuddy-code') return <CodeBuddyWebUiActions {...props} />
  if (props.config.presetId === 'hermes') return props.secondary ? null : <HermesWebUiActions {...props} />
  const id = LOCAL_AGENT_WEB_UI_IDS.find((id) => id === props.config.presetId)
  return id ? <ManagedWebUiActions key={id} {...props} id={id} /> : null
}

function HermesWebUiActions({ config, disabled }: Props) {
  const controller = useHermesDashboardController(CodeCli.HERMES)
  return (
    <AgentWebUiControl
      disabled={disabled || (!config.enabled && !controller.running)}
      running={controller.running}
      pending={controller.launching || controller.starting || controller.stopping}
      onStart={controller.onLaunch}
      onStop={() => void controller.onStop()}
      onOpen={controller.onOpenDashboard}
    />
  )
}

function ManagedWebUiActions({ config, agentId, secondary, disabled, id }: Props & { id: LocalAgentWebUiId }) {
  const { t } = useTranslation()
  const { openSmartMiniApp } = useMiniAppPopup()
  const statuses = useSharedCacheValue('feature.local_agent.web_ui.status')
  const [pending, setPending] = useState(false)
  const status = statuses?.[id]
  const active = status?.status === 'running' || status?.status === 'starting'
  if (active ? status.agentId !== agentId : secondary) return null
  const open = (url: string) =>
    openSmartMiniApp({
      appId: `local-agent-web-${agentId ?? id}`,
      logo: cliTabIcon(getLocalAgentCliToolId(id) ?? id),
      name: LOCAL_AGENT_PRESETS.find((preset) => preset.id === id)!.name,
      url
    })
  const run = async (stop: boolean) => {
    if (pending) return
    setPending(true)
    try {
      if (stop) await ipcApi.request('ai.local_agents.web_stop', { presetId: id, agentId })
      else await ipcApi.request('ai.local_agents.web_start', { ...config, ...(agentId && { agentId }) })
    } catch {
      toast.error(t(stop ? 'code.web_ui.stop_failed' : 'code.launch.error'))
    } finally {
      setPending(false)
    }
  }
  return (
    <AgentWebUiControl
      disabled={disabled || (!config.enabled && status?.status !== 'running')}
      running={status?.status === 'running'}
      pending={pending || status?.status === 'starting'}
      onStart={() => void run(false)}
      onStop={() => void run(true)}
      onOpen={() => {
        ipcApi
          .request('ai.local_agents.web_open', { presetId: id, agentId })
          .then(open)
          .catch(() => toast.error(t('code.launch.error')))
      }}
    />
  )
}
