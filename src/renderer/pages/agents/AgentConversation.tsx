import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useSession } from '@renderer/hooks/agent/useSession'
import type { AgentConversationProps } from '@renderer/hooks/plugins/agentScope'
import { cn } from '@renderer/utils/style'
import { isDataApiNotFoundError } from '@shared/data/api/errors'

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
  const { t } = useTranslation()
  const [locateMessageId, setLocateMessageId] = useState(initialMessageId)
  const { session: rawSession, error: sessionError, isLoading: sessionLoading } = useSession(sessionId)
  const isNotFound = isDataApiNotFoundError(sessionError)
  const session = !isNotFound && rawSession?.id === sessionId ? rawSession : undefined
  const conversationBootstrap = useAgentConversationBootstrap({
    session: session ?? null,
    sessionLoading: !session && sessionLoading,
    sessionSource: session ? 'query' : 'none'
  })

  if (!sessionLoading && !session && unavailable) return unavailable
  if (!sessionLoading && isNotFound) {
    return (
      <div className={cn('flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background', className)}>
        {toolbar && <div className="shrink-0">{toolbar}</div>}
        <div
          role="status"
          className="flex flex-1 flex-col items-center justify-center gap-1 px-6 text-center text-sm text-muted-foreground">
          <p className="font-medium text-foreground">{t('agent.session.error.deleted')}</p>
          <p>{t('agent.session.error.deleted_description')}</p>
        </div>
      </div>
    )
  }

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
