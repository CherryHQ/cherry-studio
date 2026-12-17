import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { type AgentChatSlotProps, useAgentClient } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button } from '@cherrystudio/ui'
import { useAgents } from '@renderer/hooks/agent/useAgent'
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
  const client = useAgentClient()
  const { t } = useTranslation()
  const [created, setCreated] = useState<string>()
  const [pending, setPending] = useState(false)
  const current = sessionId ?? created
  const { agents, isLoading } = useAgents({ enabled: !current })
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
    if (!client) return
    setPending(true)
    try {
      const session = await client.sessions.create({ agentId, name })
      setCreated(session.id)
      onSessionCreated?.(session)
    } catch {
      toast.error(t('agent.session.create.error.failed'))
    } finally {
      setPending(false)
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
