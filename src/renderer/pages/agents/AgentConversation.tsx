import { type ReactNode, useState } from 'react'

import { useSession } from '@renderer/hooks/agent/useSession'
import type { AgentConversationProps } from '@renderer/hooks/plugins/agentScope'
import { cn } from '@renderer/utils/style'

import AgentChat from './AgentChat'
import { useAgentConversationBootstrap } from './useAgentConversationBootstrap'

export default function AgentConversation({
  sessionId,
  toolbar,
  className,
  getContext,
  initialMessageId,
  hideNavbar,
  unavailable
}: AgentConversationProps & { initialMessageId?: string; hideNavbar?: boolean; unavailable?: ReactNode }): ReactNode {
  const [locateMessageId, setLocateMessageId] = useState(initialMessageId)
  const { session, isLoading: sessionLoading } = useSession(sessionId)
  const conversationBootstrap = useAgentConversationBootstrap({
    session: session ?? null,
    sessionLoading,
    sessionSource: session ? 'query' : 'none'
  })

  if (!sessionLoading && !session && unavailable) return unavailable

  return (
    <div className={cn('flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background', className)}>
      {toolbar && <div className="shrink-0">{toolbar}</div>}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <AgentChat
          conversationBootstrap={conversationBootstrap}
          conversationToolbar={hideNavbar ? false : undefined}
          locateMessageId={locateMessageId}
          onLocateMessageHandled={() => setLocateMessageId(undefined)}
          getPageContext={getContext}
          showResourceListControls={false}
          paneOpen={false}
          sessionPaneOpen={false}
          hideRightPane
        />
      </div>
    </div>
  )
}
