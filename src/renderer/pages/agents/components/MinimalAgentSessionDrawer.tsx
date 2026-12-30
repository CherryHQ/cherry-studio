import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, PageSidePanel, ScrollArea, SearchInput, Skeleton } from '@cherrystudio/ui'
import {
  ResourceList,
  RESOURCE_LIST_DEFAULT_ROW_LAYOUT,
  RESOURCE_LIST_INTERACTIVE_ROW_CLASS,
  RESOURCE_LIST_LABEL_CLASS,
  RESOURCE_LIST_SELECTED_ROW_CLASS,
  RESOURCE_LIST_VISUAL_ROW_CLASS
} from '@renderer/components/chat/resourceList/base'
import NewConversationIcon from '@renderer/components/icons/NewConversationIcon'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { compareConversationListItems } from '@renderer/utils/chat/conversationListSort'
import { getResourceTimeBucket } from '@renderer/utils/chat/resourceListBase'
import { matchesSearchText } from '@renderer/utils/pinyin'
import { isWin } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

type SessionSource = Pick<AgentSessionsSource, 'sessions' | 'isFullyLoaded' | 'reload' | 'error' | 'refreshError'>

function SessionDrawerBody({
  agent,
  source,
  activeSessionId,
  onOpen
}: {
  agent: Pick<AgentEntity, 'id' | 'name'>
  source: SessionSource
  activeSessionId: string | null
  onOpen: (target: AgentSessionEntity | 'new') => void
}) {
  const { t, i18n } = useTranslation()
  const [query, setQuery] = useState('')
  const dateTime = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }),
    [i18n.language]
  )
  const sessions = useMemo(
    () =>
      source.sessions
        .filter((session) => session.agentId === agent.id)
        .sort(compareConversationListItems({ by: 'lastActivityAt', direction: 'desc' }))
        .map((session) => ({
          session,
          title: session.name.trim() || dateTime.format(new Date(session.lastActivityAt)),
          bucket: getResourceTimeBucket(session.lastActivityAt)
        })),
    [agent.id, dateTime, source.sessions]
  )
  const search = query.trim()
  const groups = Map.groupBy(
    sessions.filter(({ title }) => matchesSearchText(title, search)),
    ({ bucket }) => bucket
  )
  const labels = {
    today: t('agent.session.group.today'),
    yesterday: t('agent.session.group.yesterday'),
    'this-week': t('agent.session.group.this_week'),
    earlier: t('agent.session.group.earlier')
  }

  return (
    <>
      <div className="flex shrink-0 items-center gap-2 px-5 pb-2">
        <SearchInput
          aria-label={t('chat.topics.search.title')}
          placeholder={t('chat.topics.search.placeholder')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery('')}
          clearLabel={t('globalSearch.clear')}
          containerClassName="h-8 min-w-0 flex-1 rounded-lg"
        />
        <Button size="sm" variant="outline" className="h-8 rounded-lg" onClick={() => onOpen('new')}>
          <NewConversationIcon size={16} />
          {t('chat.add.topic.title')}
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'px-2.5 pb-4' }}>
        {source.error || source.refreshError ? (
          <div role="alert" className="flex items-center justify-center gap-2 p-3 text-sm text-muted-foreground">
            {t('agent.session.get.error.failed')}
            <Button size="sm" variant="ghost" onClick={() => void source.reload()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : !source.isFullyLoaded ? (
          <Skeleton className="h-10 w-full rounded-lg" />
        ) : groups.size === 0 ? (
          <p role="status" className="py-8 text-center text-sm text-muted-foreground">
            {t(search ? 'common.no_results' : 'history.records.empty.title')}
          </p>
        ) : null}
        {Array.from(groups, ([bucket, rows]) => (
          <section key={bucket}>
            <h3
              className={cn(
                RESOURCE_LIST_DEFAULT_ROW_LAYOUT.className,
                RESOURCE_LIST_LABEL_CLASS,
                'flex items-center px-2.5 text-muted-foreground'
              )}>
              {labels[bucket]}
            </h3>
            <ul>
              {rows.map(({ session, title }) => {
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
          </section>
        ))}
      </ScrollArea>
    </>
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
  onOpen: (target: AgentSessionEntity | 'new') => void
}) {
  const { t } = useTranslation()
  return (
    <PageSidePanel
      open={!!agent}
      onClose={onClose}
      title={
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0">{t('minimal.session_list')}</span>
          <span className="truncate text-sm font-normal text-muted-foreground">{agent?.name}</span>
        </span>
      }
      closeLabel={t('common.close')}
      contentClassName={cn(
        '[-webkit-app-region:no-drag]',
        isWin && 'top-[calc(env(titlebar-area-height,0px)+0.75rem)]'
      )}
      bodyClassName="flex min-h-0 flex-col space-y-0 px-0 pt-2 pb-0">
      {agent && (
        <SessionDrawerBody
          key={agent.id}
          agent={agent}
          source={source}
          activeSessionId={activeSessionId}
          onOpen={onOpen}
        />
      )}
    </PageSidePanel>
  )
}
