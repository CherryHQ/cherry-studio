import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, PageSidePanel, ScrollArea, Skeleton } from '@cherrystudio/ui'
import {
  ResourceList,
  RESOURCE_LIST_DEFAULT_ROW_LAYOUT,
  RESOURCE_LIST_INTERACTIVE_ROW_CLASS,
  RESOURCE_LIST_SELECTED_ROW_CLASS,
  RESOURCE_LIST_VISUAL_ROW_CLASS
} from '@renderer/components/chat/resourceList/base'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { compareConversationListItems } from '@renderer/utils/chat/conversationListSort'
import { isWin } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

type SessionSource = Pick<AgentSessionsSource, 'sessions' | 'isFullyLoaded' | 'reload' | 'error' | 'refreshError'>

function SessionDrawerBody({
  agentId,
  source,
  activeSessionId,
  onOpen
}: {
  agentId: string
  source: SessionSource
  activeSessionId: string | null
  onOpen: (session: AgentSessionEntity) => void
}) {
  const { t, i18n } = useTranslation()
  const dateTime = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }),
    [i18n.language]
  )
  const sessions = useMemo(
    () =>
      source.sessions
        .filter((session) => session.agentId === agentId)
        .sort(compareConversationListItems({ by: 'lastActivityAt', direction: 'desc' }))
        .map((session) => ({
          session,
          title: session.name.trim() || dateTime.format(new Date(session.lastActivityAt))
        })),
    [agentId, dateTime, source.sessions]
  )

  return (
    <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'px-5 pb-4' }}>
      {source.error || source.refreshError ? (
        <div role="alert" className="flex items-center justify-center gap-2 p-3 text-sm text-muted-foreground">
          {t('agent.session.get.error.failed')}
          <Button size="sm" variant="ghost" onClick={() => void source.reload()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : !source.isFullyLoaded ? (
        <Skeleton className="h-10 w-full rounded-lg" />
      ) : sessions.length === 0 ? (
        <p role="status" className="py-8 text-center text-sm text-muted-foreground">
          {t('history.records.empty.title')}
        </p>
      ) : null}
      {sessions.length > 0 && (
        <ul>
          {sessions.map(({ session, title }) => {
            const selected = session.id === activeSessionId
            return (
              <li key={session.id} className={cn(RESOURCE_LIST_DEFAULT_ROW_LAYOUT.className, 'flex items-center')}>
                <Button
                  variant="ghost"
                  className={cn(
                    'group w-full',
                    RESOURCE_LIST_VISUAL_ROW_CLASS,
                    selected ? RESOURCE_LIST_SELECTED_ROW_CLASS : RESOURCE_LIST_INTERACTIVE_ROW_CLASS
                  )}
                  aria-pressed={selected}
                  data-selected={selected || undefined}
                  onClick={() => onOpen(session)}>
                  <ResourceList.ItemTitle fade title={title}>
                    {title}
                  </ResourceList.ItemTitle>
                </Button>
              </li>
            )
          })}
        </ul>
      )}
    </ScrollArea>
  )
}

export function MinimalAgentSessionDrawer({
  agent,
  source,
  activeSessionId,
  onClose,
  onOpen
}: {
  agent?: Pick<AgentEntity, 'id' | 'name'>
  source: SessionSource
  activeSessionId: string | null
  onClose: () => void
  onOpen: (session: AgentSessionEntity) => void
}) {
  const { t } = useTranslation()
  return (
    <PageSidePanel
      open={!!agent}
      onClose={onClose}
      title={
        <>
          {t('minimal.session_list')}
          {agent && <span className="sr-only"> {agent.name}</span>}
        </>
      }
      closeLabel={t('common.close')}
      contentClassName={cn(
        '[-webkit-app-region:no-drag]',
        isWin && 'top-[calc(env(titlebar-area-height,0px)+0.75rem)]'
      )}
      bodyClassName="flex min-h-0 flex-col space-y-0 px-0 pt-2 pb-0">
      {agent && (
        <SessionDrawerBody agentId={agent.id} source={source} activeSessionId={activeSessionId} onOpen={onOpen} />
      )}
    </PageSidePanel>
  )
}
