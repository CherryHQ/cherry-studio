import { ArrowRight, Bot, ChevronDown, Clock3, FileSearch, MousePointerClick } from 'lucide-react'
import { type MouseEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmojiIcon } from '@cherrystudio/ui'
import HighlightText from '@renderer/components/HighlightText'
import { getSettingsSectionTitleKey } from '@renderer/components/settingsMenu'
import { cn } from '@renderer/utils/style'
import { formatRelativeTime } from '@renderer/utils/time'
import type { EntitySearchItem } from '@shared/data/api/schemas/search'
import type { AgentSessionMessageSearchRole } from '@shared/data/types/message'

import { GlobalSearchSessionContext } from './GlobalSearchEntryContext'
import type {
  GlobalMessageSearchPanelGroup,
  GlobalMessageSearchPanelItem,
  GlobalSearchGroupId,
  GlobalSearchPanelGroup,
  GlobalSearchPanelGroupFooter,
  GlobalSearchPanelItem
} from './globalSearchGroups'
import { getGlobalSearchOptionDomId } from './useGlobalSearchKeyboard'

const RESULT_ICONS: Record<EntitySearchItem['type'], typeof Bot> = {
  session: MousePointerClick,
  agent: Bot,
  'knowledge-base': FileSearch
}

const RECENT_ICONS = {
  route: Clock3,
  session: MousePointerClick
}

const GROUP_LABEL_KEYS: Record<GlobalSearchGroupId, string> = {
  recent: 'globalSearch.groups.recent',
  session: 'globalSearch.groups.session',
  message: 'globalSearch.groups.message',
  agent: 'globalSearch.groups.agent',
  'knowledge-base': 'globalSearch.groups.knowledge-base'
}

const RESULT_TYPE_LABEL_KEYS: Record<EntitySearchItem['type'], string> = {
  session: 'globalSearch.resultTypes.session',
  agent: 'globalSearch.resultTypes.agent',
  'knowledge-base': 'common.knowledge_base'
}

const MESSAGE_ROLE_LABEL_KEYS: Record<AgentSessionMessageSearchRole, string> = {
  assistant: 'globalSearch.messageSearch.roles.assistant',
  system: 'globalSearch.messageSearch.roles.system',
  user: 'globalSearch.messageSearch.roles.user'
}

function getGroupLabelKey(groupId: GlobalSearchGroupId) {
  return GROUP_LABEL_KEYS[groupId]
}

function getResultTypeLabelKey(type: EntitySearchItem['type']) {
  return RESULT_TYPE_LABEL_KEYS[type]
}

function getMessageRoleLabelKey(role: AgentSessionMessageSearchRole) {
  return MESSAGE_ROLE_LABEL_KEYS[role]
}

function getMessageActorLabel(
  result: GlobalMessageSearchPanelItem & { kind: 'message' },
  t: (key: string) => string,
  userName?: string
) {
  if (!result.result.role || result.result.role === 'user') {
    return userName?.trim() || t(getMessageRoleLabelKey('user'))
  }

  return t(getMessageRoleLabelKey(result.result.role))
}

function getResultSubtitle(result: EntitySearchItem, t: (key: string) => string) {
  return result.subtitle ?? t(getResultTypeLabelKey(result.type))
}

export function GlobalSearchGroupHeader({ group }: { group: GlobalSearchPanelGroup }) {
  const { t } = useTranslation()

  return (
    <div
      role="presentation"
      className="text-muted-foreground flex h-7 items-center gap-1.5 px-5 pt-1 text-sm font-medium">
      <span>{t(getGroupLabelKey(group.id))}</span>
      <span>·</span>
      <span>{group.total ?? group.items.length}</span>
    </div>
  )
}

export function GlobalSearchGroupFooter({
  active,
  domId,
  footer,
  onMouseEnter,
  onOpen
}: {
  active: boolean
  domId: string
  footer: GlobalSearchPanelGroupFooter
  onMouseEnter: () => void
  onOpen: () => void
}) {
  const { t } = useTranslation()
  const label =
    footer.kind === 'expand-results'
      ? t('globalSearch.showMore', { count: footer.remainingCount })
      : t('globalSearch.messageSearch.viewMore')
  const Icon = footer.kind === 'expand-results' ? ChevronDown : ArrowRight

  return (
    <div className="h-9 pt-1">
      <button
        type="button"
        id={domId}
        role="option"
        aria-selected={active}
        onMouseEnter={onMouseEnter}
        onClick={onOpen}
        className={cn(
          'mx-5 flex h-8 w-[calc(100%-2.5rem)] items-center gap-1 rounded-lg py-0 pr-3 pl-8 text-left text-xs font-medium transition-[color]',
          active
            ? 'bg-muted/60 text-accent-foreground'
            : 'text-muted-foreground hover:bg-muted/40 hover:text-foreground'
        )}>
        <span>{label}</span>
        <Icon className="size-4" />
      </button>
    </div>
  )
}

export function GlobalSearchRow({
  item,
  active,
  language,
  query,
  onMouseEnter,
  onOpen
}: {
  item: Exclude<GlobalSearchPanelItem, { kind: 'message' } | { kind: 'message-parent' }>
  active: boolean
  language: string
  query: string
  onMouseEnter: () => void
  onOpen: () => void
}) {
  const { t } = useTranslation()
  const isRecent = item.kind === 'recent'
  let title = isRecent ? item.recent.title : item.result.title
  if (isRecent && item.recent.kind === 'route') {
    const sectionTitleKey = getSettingsSectionTitleKey(item.recent.url)
    if (sectionTitleKey) title = t('globalSearch.settingsTitle', { section: t(sectionTitleKey) })
  }
  const entryType = isRecent ? item.recent.kind : item.result.type
  const isConversation = entryType === 'session'
  const subtitle = isRecent || isConversation ? undefined : getResultSubtitle(item.result, t)
  const sessionId = isRecent
    ? item.recent.kind === 'session'
      ? item.recent.sessionId
      : undefined
    : item.result.type === 'session'
      ? item.result.target.sessionId
      : undefined
  const Icon = isRecent ? RECENT_ICONS[item.recent.kind] : RESULT_ICONS[item.result.type]
  const emoji = !isRecent && ['agent', 'knowledge-base'].includes(item.result.type) ? item.result.emoji : undefined
  const displayTimestamp = isRecent ? undefined : (item.result.lastActivityAt ?? item.result.updatedAt)
  const timestampLabel = displayTimestamp ? formatRelativeTime(displayTimestamp, language) : undefined

  return (
    <button
      type="button"
      id={getGlobalSearchOptionDomId(item.id)}
      role="option"
      aria-selected={active}
      onMouseEnter={onMouseEnter}
      onClick={onOpen}
      className={cn(
        'mx-5 flex h-[48px] w-[calc(100%-2.5rem)] items-center gap-2.5 rounded-[12px] px-3 text-left transition-[color]',
        active ? 'bg-muted/60 text-accent-foreground' : 'hover:bg-muted/40'
      )}>
      {emoji ? (
        <EmojiIcon emoji={emoji} size={32} className="bg-muted/50" />
      ) : (
        <span className="text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-full bg-muted/50">
          <Icon className="size-4" />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm leading-5 font-medium text-foreground">
          <HighlightText text={title || t('common.unnamed')} keyword={query} />
        </span>
        {subtitle && (
          <span className="text-muted-foreground block truncate text-xs leading-4">
            <HighlightText text={subtitle} keyword={query} />
          </span>
        )}
      </span>
      {sessionId && <GlobalSearchSessionContext key={sessionId} sessionId={sessionId} />}
      {timestampLabel && (
        <span className="text-muted-foreground ml-2 shrink-0 text-xs leading-4" title={displayTimestamp}>
          {timestampLabel}
        </span>
      )}
    </button>
  )
}

type GlobalMessageSearchInset = 'default' | 'nested'

export function GlobalMessageSearchGroupHeader({
  group,
  inset = 'default'
}: {
  group: GlobalMessageSearchPanelGroup
  inset?: GlobalMessageSearchInset
}) {
  const { t } = useTranslation()

  return (
    <div
      role="presentation"
      className={cn('flex h-8 items-center gap-2 text-sm', inset === 'nested' ? 'px-8' : 'px-5')}>
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted/50">
        <MousePointerClick className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1 truncate font-semibold text-foreground">
        {group.title || t('common.unnamed')}
      </span>
      <span className="text-muted-foreground ml-2 flex h-5 shrink-0 items-center gap-1 rounded-[6px] bg-muted/40 px-1.5 text-xs font-medium">
        <span>{t('globalSearch.messageSearch.sources.session')}</span>
        <span>·</span>
        <span>{group.total}</span>
      </span>
    </div>
  )
}

export function GlobalMessageSearchRow({
  active,
  item,
  inset = 'default',
  language,
  query,
  userName,
  onMouseEnter,
  onOpen,
  onJump
}: {
  active: boolean
  item: GlobalMessageSearchPanelItem
  inset?: GlobalMessageSearchInset
  language: string
  query: string
  userName?: string
  onMouseEnter: () => void
  onOpen: () => void
  onJump: () => void
}) {
  const { t } = useTranslation()
  const [isJumpActionVisible, setIsJumpActionVisible] = useState(false)

  if (item.kind === 'more') {
    return (
      <div className="h-9 pt-1">
        <button
          type="button"
          id={getGlobalSearchOptionDomId(item.id)}
          role="option"
          aria-selected={active}
          onMouseEnter={onMouseEnter}
          onClick={onOpen}
          className={cn(
            'flex h-8 items-center gap-1 rounded-lg py-0 pr-3 pl-8 text-left text-xs font-medium transition-[color]',
            inset === 'nested' ? 'mx-8 w-[calc(100%-4rem)]' : 'mx-5 w-[calc(100%-2.5rem)]',
            active
              ? 'bg-muted/60 text-accent-foreground'
              : 'text-muted-foreground hover:bg-muted/40 hover:text-foreground'
          )}>
          <span>{t('globalSearch.messageSearch.more', { count: item.remainingCount })}</span>
          <ChevronDown className="size-4" />
        </button>
      </div>
    )
  }

  const updatedAtLabel = formatRelativeTime(item.result.createdAt, language)
  const actorLabel = getMessageActorLabel(item, t, userName)
  const jumpLabel = t('globalSearch.messageSearch.jumpToMessage')
  const handleJumpClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    onJump()
  }
  const handleMouseEnter = () => {
    setIsJumpActionVisible(true)
    onMouseEnter()
  }

  return (
    <div
      id={getGlobalSearchOptionDomId(item.id)}
      role="option"
      aria-selected={active}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={() => setIsJumpActionVisible(false)}
      onClick={onOpen}
      className={cn(
        'group flex h-11 cursor-pointer items-center gap-2 rounded-[10px] pr-3 pl-8 text-left transition-[color]',
        inset === 'nested' ? 'mx-8 w-[calc(100%-4rem)]' : 'mx-5 w-[calc(100%-2.5rem)]',
        active ? 'bg-muted/60 text-accent-foreground' : 'hover:bg-muted/40'
      )}>
      <span className="min-w-0 flex-1 truncate text-sm leading-5 text-foreground">
        <span className="text-muted-foreground font-medium">{actorLabel}</span>
        <span className="text-muted-foreground">: </span>
        <HighlightText text={item.result.snippet} keyword={query} />
      </span>
      {updatedAtLabel && (
        <span
          className="relative ml-2 flex h-7 min-w-19 shrink-0 items-center justify-end"
          title={item.result.createdAt}>
          <span className="text-muted-foreground text-xs leading-4 whitespace-nowrap transition-opacity group-focus-within:opacity-0 group-hover:opacity-0">
            {updatedAtLabel}
          </span>
          <button
            type="button"
            aria-label={jumpLabel}
            aria-hidden={!isJumpActionVisible}
            tabIndex={isJumpActionVisible ? 0 : -1}
            title={jumpLabel}
            onClick={handleJumpClick}
            className="text-muted-foreground pointer-events-none absolute right-0 flex size-7 items-center justify-center rounded-[7px] opacity-0 transition-[background-color,color,opacity] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 hover:bg-accent hover:text-foreground">
            <ArrowRight className="size-4" />
          </button>
        </span>
      )}
    </div>
  )
}

export function GlobalSearchRecentHint({ label, offset }: { label: string; offset: number }) {
  return (
    <div className="text-muted-foreground pointer-events-none absolute right-5 left-5 text-sm" style={{ top: offset }}>
      {label}
    </div>
  )
}

export function GlobalSearchState({ label }: { label: string }) {
  return <div className="text-muted-foreground flex h-full items-center justify-center text-sm">{label}</div>
}
