import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { usePluginScopeId } from '@cherrystudio/plugin-sdk/host'
import { useAgent } from '@cherrystudio/plugin-sdk/ui'
import type { AgentChatSlotProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button } from '@cherrystudio/ui'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { createHostPluginApi } from '@renderer/services/plugins/rendererPluginApi'
import { toast } from '@renderer/services/toast'

import AgentConversation from './AgentConversation'

export default function AgentChatSlot({
  sessionId,
  name,
  onSessionCreated,
  getContext,
  className,
  toolbar
}: AgentChatSlotProps) {
  const scopedAgent = useAgent()
  const scope = usePluginScopeId()
  const { t } = useTranslation()
  const [created, setCreated] = useState<string>()
  const [pending, setPending] = useState(false)
  const hostAbortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    hostAbortRef.current = controller
    return () => {
      controller.abort()
    }
  }, [])
  const current = sessionId ?? created
  const unavailable = scope !== null && !scopedAgent
  const { agents, isLoading } = useAgents({ enabled: !current && !unavailable })
  if (unavailable) return null
  if (current)
    return (
      <AgentConversation
        key={current}
        sessionId={current}
        getContext={getContext}
        className={className}
        toolbar={toolbar}
      />
    )
  async function start(agentId: string) {
    setPending(true)
    const signal = (hostAbortRef.current ??= new AbortController()).signal
    try {
      const agent = scopedAgent ?? createHostPluginApi(signal).agent
      const session = await agent.sessions.create({ agentId, name }, { signal })
      if (signal.aborted) return
      setCreated(session.id)
      onSessionCreated?.(session)
    } catch (error) {
      if (signal.aborted || (error instanceof PluginError && error.code === PluginErrorCode.CANCELLED)) {
        return
      }
      toast.error(t('agent.session.create.error.failed'))
    } finally {
      if (!signal.aborted) setPending(false)
    }
  }
  return (
    <div className={className}>
      {toolbar}
      {!isLoading && !agents.length && t('selector.agent.empty_text')}
      {agents.map((agent) => (
        <Button key={agent.id} disabled={pending} variant="outline" onClick={() => void start(agent.id)}>
          {t('agent.session.new')} · {agent.name}
        </Button>
      ))}
    </div>
  )
}
