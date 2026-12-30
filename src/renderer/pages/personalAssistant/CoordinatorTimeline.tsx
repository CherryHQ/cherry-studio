import dayjs from 'dayjs'
import { isEqual } from 'es-toolkit'
import { ArrowUpRight, BellOff, CornerDownLeft, FileSymlink, Moon } from 'lucide-react'
import { Fragment, memo, type ReactNode, type Ref, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { useChatBottomOverlayInset } from '@renderer/components/chat/layout/ChatViewportInsetContext'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import MainTextBlock from '@renderer/components/chat/messages/blocks/MainTextBlock'
import { MessagePartsScopeProvider } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import MessageContent from '@renderer/components/chat/messages/frame/MessageContent'
import MessageErrorBoundary from '@renderer/components/chat/messages/frame/MessageErrorBoundary'
import MessageMenuBar from '@renderer/components/chat/messages/frame/MessageMenuBar'
import { useMessageAuthorAvatarSources } from '@renderer/components/chat/messages/hooks/useMessageAuthorAvatarSources'
import { useMessageExportActions } from '@renderer/components/chat/messages/hooks/useMessageExportActions'
import { useMessageHeaderCapabilities } from '@renderer/components/chat/messages/hooks/useMessageHeaderCapabilities'
import { useMessageListRenderConfig } from '@renderer/components/chat/messages/hooks/useMessageListRenderConfig'
import { useMessageMenuConfig } from '@renderer/components/chat/messages/hooks/useMessageMenuConfig'
import { useMessagePlatformActions } from '@renderer/components/chat/messages/hooks/useMessagePlatformActions'
import { MessageBody, MessagesContainer } from '@renderer/components/chat/messages/layout/shared'
import { useMessageMountLeases } from '@renderer/components/chat/messages/list/MessageMountLeaseContext'
import {
  MessageVirtualList,
  type MessageVirtualListHandle
} from '@renderer/components/chat/messages/list/MessageVirtualList'
import { MessageContentProvider } from '@renderer/components/chat/messages/MessageContentProvider'
import { MessageGenUiContent } from '@renderer/components/chat/messages/tools/genUi/MessageGenUi'
import { isKnownNavigationPath, NavigateToolInline } from '@renderer/components/chat/messages/tools/NavigateTool'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import { toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { dataApiService } from '@renderer/data/DataApiService'
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { ExportMessagesToObsidian } from '@renderer/types/messageExport'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AssistantConversation, AssistantEntry, WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { CherryMessagePart } from '@shared/data/types/message'

import { ApprovalCard, type usePersonalAssistantApprovals } from './PersonalAssistantApprovals'
import { AttachmentButtons, WorkGroupCard, WorkRow } from './WorkCard'

const exportToObsidian: ExportMessagesToObsidian = async (title, messages) => {
  const { default: popup } = await import('@renderer/components/ObsidianExportPopup')
  return popup.show({ title, messages, processingMethod: '1' })
}

type MessageScope = {
  sessionId: string
  acquireLease: (id: string) => () => void
  artifactScope?: string
  onRefresh?: () => void
}

function formatEntryTimestamp(createdAt: number): string {
  const time = dayjs(createdAt)
  return time.isSame(dayjs(), 'day') ? time.format('HH:mm') : time.format('MM/DD HH:mm')
}

function QuietHoursOverrideAction({ subscriptionId }: { subscriptionId: string }) {
  const { t } = useTranslation()
  const [muting, setMuting] = useState(false)
  const [muted, setMuted] = useState(false)

  const handleMute = async () => {
    if (muting || muted) return
    setMuting(true)
    try {
      await dataApiService.patch(`/pa/event-subscriptions/${encodeURIComponent(subscriptionId)}`, {
        body: { notifyDuringQuietHours: false }
      })
      setMuted(true)
    } catch {
      toast.error(t('personal_assistant.shared_settings.save_error'))
    } finally {
      setMuting(false)
    }
  }

  return (
    <div className="mt-2 flex items-center">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={muting || muted}
        onClick={() => void handleMute()}
        className="h-6 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground">
        <BellOff aria-hidden className="size-3 shrink-0" />
        <span>
          {t(
            muted ? 'personal_assistant.events.muted_in_quiet_hours' : 'personal_assistant.events.mute_in_quiet_hours'
          )}
        </span>
      </Button>
    </div>
  )
}

function PublicGenUi({
  entry,
  rowId,
  sessionId,
  acquireLease,
  artifactScope,
  onRefresh
}: { entry: AssistantEntry; rowId: string } & MessageScope) {
  const { t } = useTranslation()
  const [sending, setSending] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const inScope = artifactScope === undefined || entry.workspaceId === undefined || artifactScope === entry.workspaceId
  const interactive = inScope && !sending && !!onRefresh
  const send = async (text: string) => {
    if (!interactive) return
    const release = acquireLease(rowId)
    setSending(true)
    try {
      const current =
        artifactScope === undefined
          ? await dataApiService.get('/pa/conversation')
          : await dataApiService.get('/pa/conversation', { query: { coordinatorWorkspaceId: artifactScope } })
      if (!container.current) return
      const source = current.entries.find(({ id }) => id === entry.id)
      if (
        !source ||
        source.workspaceId !== entry.workspaceId ||
        source.workRef !== entry.workRef ||
        source.revision !== entry.revision ||
        !isEqual(source.genUi, entry.genUi)
      ) {
        toast.error(t('personal_assistant.send_error'))
        return
      }
      // A reply button starts a new input in its original scope, independent of the draft or selected work.
      const result = await ipcApi.request('ai.personal_assistant.submit', {
        userMessageParts: [{ type: 'text', text }],
        ...(artifactScope !== undefined
          ? { coordinatorWorkspaceId: artifactScope }
          : { workspaceId: entry.workspaceId })
      })
      if (result.mode === 'blocked' || (result.mode === 'command' && !result.accepted))
        toast.error(t('personal_assistant.send_error'))
    } catch {
      toast.error(t('personal_assistant.send_unknown'))
    } finally {
      release()
      setSending(false)
      onRefresh()
    }
  }
  return (
    <div ref={container} className="w-full min-w-0">
      <MessageGenUiContent
        draftKey={`chat.gen_ui.draft.${sessionId}.${entry.id}`}
        input={entry.genUi}
        interactive={interactive}
        onSend={(text) => void send(text)}
      />
    </div>
  )
}

type PublicRow = { message: MessageListItem; entries: AssistantEntry[]; parts: CherryMessagePart[] }

const PublicMessage = memo(function PublicMessage({
  message,
  entries,
  parts,
  latest,
  aiDisclaimer,
  workspaceLabel,
  referencedWork,
  onPreviewWork,
  onPreviewBrief,
  ...scope
}: PublicRow &
  MessageScope & {
    latest: boolean
    aiDisclaimer?: string
    workspaceLabel?: string
    referencedWork?: WorkCardData
    onPreviewWork?: (workRef: string) => void
    onPreviewBrief?: (entry: AssistantEntry) => void
  }) {
  const { t } = useTranslation()
  const rowRef = useRef<HTMLDivElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const first = entries[0]
  if (first.briefItems && first.briefItems.length > 0) {
    return (
      <div ref={rowRef} data-ui="chat.message" data-message-id={first.id} className="py-1.5">
        <article
          data-ui="personal-assistant.brief-row"
          className="flex w-full min-w-0 items-center rounded-xl border border-border-subtle bg-card px-3.5 py-2 text-card-foreground transition-colors hover:border-border">
          <button
            type="button"
            onClick={() => onPreviewBrief?.(first)}
            className="flex min-w-0 flex-1 items-center justify-between gap-2.5 rounded-md text-left transition-colors">
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <Moon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-[13px] leading-5 font-medium text-foreground">
                {t('personal_assistant.brief.row_title', { count: first.briefItems.length })}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground">
              <span>{t('personal_assistant.brief.view_details')}</span>
              <ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
            </span>
          </button>
        </article>
      </div>
    )
  }
  const isNotice = first.kind === 'notice'
  const isUser = first.kind === 'input'
  const quietHoursOverrideSubscriptionId = entries.find(
    (entry) => entry.quietHoursOverrideSubscriptionId
  )?.quietHoursOverrideSubscriptionId
  const hasText = entries.some((entry) => Boolean(entry.text.trim()))
  const custom =
    entries.length > 1 || first.attachments.length || first.workspaceFiles?.length || first.genUi || first.navigation

  const assistantCustomContent = custom ? (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {entries.map((entry) => (
        <Fragment key={entry.id}>
          {entry.attachments.length ? <AttachmentButtons source={entry} artifactScope={scope.artifactScope} /> : null}
          {entry.workspaceFiles?.map((filename, index) => (
            <span key={index} className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <FileSymlink aria-hidden className="size-4 shrink-0" />
              <span className="truncate" title={filename}>
                {filename}
              </span>
            </span>
          ))}
          {entry.text ? (
            entries.length === 1 ? (
              <MessageContent message={message} />
            ) : (
              <MainTextBlock id={entry.id} content={entry.text} role="assistant" isStreaming={false} />
            )
          ) : null}
          {entry.genUi ? <PublicGenUi entry={entry} rowId={first.id} {...scope} /> : null}
          {entry.navigation && isKnownNavigationPath(entry.navigation.path) ? (
            <NavigateToolInline input={entry.navigation} onNavigate={({ path, query }) => openRoute(path, query)} />
          ) : null}
        </Fragment>
      ))}
    </div>
  ) : null

  const showStaticFooter = (latest && !isUser) || Boolean(aiDisclaimer)
  const menuBar = hasText ? (
    <div
      className={cn(
        showStaticFooter
          ? cn(
              'opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/pa-message:opacity-100 has-[[data-slot=dropdown-menu-trigger][data-state=open]]:opacity-100 no-hover:opacity-100',
              !isUser && '-ms-1.5',
              menuOpen && 'opacity-100'
            )
          : cn(
              'pointer-events-none absolute -bottom-3.5 z-20 rounded-lg border border-border-subtle bg-popover/95 px-1 py-0.5 text-xs text-muted-foreground opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 focus-within:pointer-events-auto focus-within:opacity-100 group-hover/pa-message:pointer-events-auto group-hover/pa-message:opacity-100 has-[[data-slot=dropdown-menu-trigger][data-state=open]]:pointer-events-auto has-[[data-slot=dropdown-menu-trigger][data-state=open]]:opacity-100 no-hover:pointer-events-auto no-hover:opacity-100',
              isUser ? 'right-2' : 'left-2',
              menuOpen && 'pointer-events-auto opacity-100'
            )
      )}>
      <MessageMenuBar
        message={message}
        isLastMessage={latest}
        isAssistantMessage={!isUser}
        isProcessing={false}
        forceVisible={menuOpen}
        messageContainerRef={rowRef as React.RefObject<HTMLDivElement>}
        onMenuOpenChange={setMenuOpen}
        variant={isUser ? 'header' : 'footer'}
      />
    </div>
  ) : null

  return (
    <MessagePartsScopeProvider messageId={message.id} parts={parts}>
      <div
        ref={rowRef}
        data-ui="chat.message"
        data-message-id={first.id}
        className={cn(
          'group/pa-message relative flex flex-col py-1 hover:z-20 focus-within:z-20',
          isUser ? 'items-end' : 'items-start'
        )}>
        {isUser ? (
          <>
            {first.workRef ? (
              referencedWork && referencedWork.blocker !== 'unavailable' ? (
                <button
                  type="button"
                  data-ui="personal-assistant.work-reference"
                  onClick={() => onPreviewWork?.(first.workRef!)}
                  className="mb-1 inline-flex max-w-[80%] items-center gap-1.5 rounded-lg border border-border-subtle bg-muted/40 px-2.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:bg-muted/70 hover:text-foreground">
                  <CornerDownLeft aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium text-foreground">
                    {referencedWork.title || t('personal_assistant.work.placeholder')}
                  </span>
                  {first.revision ? (
                    <span className="shrink-0 text-muted-foreground">
                      · {t('personal_assistant.work.revision', { revision: first.revision })}
                    </span>
                  ) : null}
                </button>
              ) : (
                <div
                  data-ui="personal-assistant.work-reference"
                  className="mb-1 inline-flex max-w-[80%] items-center gap-1.5 rounded-lg border border-border-subtle bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground">
                  <CornerDownLeft aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium text-foreground">
                    {referencedWork?.title || `#${first.workRef.slice(-8)}`}
                  </span>
                  {first.revision ? (
                    <span className="shrink-0 text-muted-foreground">
                      · {t('personal_assistant.work.revision', { revision: first.revision })}
                    </span>
                  ) : null}
                </div>
              )
            ) : null}
            {first.attachments.length || first.workspaceFiles?.length ? (
              <div className="mb-1 flex max-w-[80%] flex-col items-end gap-1">
                {first.attachments.length ? (
                  <AttachmentButtons source={first} artifactScope={scope.artifactScope} align="end" />
                ) : null}
                {first.workspaceFiles?.map((filename, index) => (
                  <span key={index} className="flex items-center gap-1.5 text-sm text-muted-foreground">
                    <FileSymlink aria-hidden className="size-4 shrink-0" />
                    <span className="truncate" title={filename}>
                      {filename}
                    </span>
                  </span>
                ))}
              </div>
            ) : null}
            {hasText ? (
              <MessageBody
                bubble
                className="pa-user-bubble w-fit max-w-[80%] rounded-2xl px-4 py-2.5 text-sm leading-6 text-foreground">
                <MessageErrorBoundary>
                  <MessageContent message={message} />
                </MessageErrorBoundary>
              </MessageBody>
            ) : null}
            {menuBar}
          </>
        ) : isNotice ? (
          <>
            <div className="w-fit max-w-[88%] rounded-2xl border border-border-subtle bg-card px-4 py-3">
              <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{t('personal_assistant.notice_badge')}</span>
                {workspaceLabel ? (
                  <>
                    <span aria-hidden>·</span>
                    <span className="truncate">{workspaceLabel}</span>
                  </>
                ) : null}
                <span aria-hidden>·</span>
                <span className="tabular-nums">{formatEntryTimestamp(first.createdAt)}</span>
              </div>
              <MessageBody className="min-w-0 text-sm leading-6 text-foreground [&_.markdown>p:last-child]:mb-0!">
                <MessageErrorBoundary>
                  {assistantCustomContent ?? <MessageContent message={message} />}
                </MessageErrorBoundary>
              </MessageBody>
              {quietHoursOverrideSubscriptionId ? (
                <QuietHoursOverrideAction
                  key={quietHoursOverrideSubscriptionId}
                  subscriptionId={quietHoursOverrideSubscriptionId}
                />
              ) : null}
            </div>
            {showStaticFooter && menuBar ? (
              <div className="mt-1 flex min-h-5 w-full items-center justify-between gap-2 text-xs text-muted-foreground">
                {menuBar}
              </div>
            ) : (
              menuBar
            )}
          </>
        ) : (
          <>
            <MessageBody className="message-assistant-bubble w-fit max-w-[88%] rounded-2xl bg-muted/60 px-4 py-3 text-sm leading-6 text-foreground empty:hidden has-[.code-block]:w-full [&_.markdown>p:last-child]:mb-0!">
              <MessageErrorBoundary>
                {assistantCustomContent ?? <MessageContent message={message} />}
              </MessageErrorBoundary>
              {quietHoursOverrideSubscriptionId ? (
                <QuietHoursOverrideAction
                  key={quietHoursOverrideSubscriptionId}
                  subscriptionId={quietHoursOverrideSubscriptionId}
                />
              ) : null}
            </MessageBody>
            {showStaticFooter && (menuBar || aiDisclaimer) ? (
              <div className="mt-1 flex min-h-5 w-full items-center justify-between gap-2 text-xs text-muted-foreground">
                {menuBar ?? <span />}
                {aiDisclaimer ? (
                  <span className="ms-auto truncate text-xs text-muted-foreground">{aiDisclaimer}</span>
                ) : null}
              </div>
            ) : (
              menuBar
            )}
          </>
        )}
        {first.state === 'retry' ? (
          <span className="mt-1 block text-xs text-muted-foreground" role="status">
            {t('personal_assistant.retry_hint')}
          </span>
        ) : null}
      </div>
    </MessagePartsScopeProvider>
  )
})

export function requestKey(approvalId: string) {
  return `request:${approvalId}`
}

export default function CoordinatorTimeline({
  listRef,
  sessionId,
  agent,
  conversation,
  approvals,
  pendingApprovalWorkRefs,
  workspaceLabels,
  previewRef,
  artifactScope,
  onRefresh,
  onContinue,
  onPreview,
  onPreviewBrief,
  onLoadEarlier,
  welcome
}: {
  listRef: Ref<MessageVirtualListHandle>
  agent: AgentEntity
  conversation: AssistantConversation
  approvals: ReturnType<typeof usePersonalAssistantApprovals>
  pendingApprovalWorkRefs?: ReadonlySet<string>
  workspaceLabels: ReadonlyMap<string, string>
  previewRef?: string
  onContinue: (work: WorkCardData) => void
  onPreview: (workRef: string) => void
  onPreviewBrief?: (entry: AssistantEntry) => void
  onLoadEarlier?: () => void
  welcome?: ReactNode
} & Omit<MessageScope, 'acquireLease'>) {
  const { t } = useTranslation()
  const { renderConfig } = useMessageListRenderConfig()
  const { forceWideLayout } = useChatLayoutMode()
  const insets = useChatBottomOverlayInset()
  const { leasedMessageIds, acquireMessageMountLease } = useMessageMountLeases()
  const topicId = `pa:${sessionId}`
  const { items, messages, partsByMessageId } = useMemo(() => {
    const { entries, work } = conversation
    const delivered = new Set(
      entries.flatMap((entry) => (entry.kind === 'answer' ? entry.attachments.map((file) => file.fileEntryId) : []))
    )
    const cards = [
      ...work.map((card) => ({
        ...card,
        artifacts: card.artifacts.filter((file) => !delivered.has(file.fileEntryId))
      })),
      ...(approvals.pending ?? []).map((request, index, all) => ({
        ...request,
        position: all.length > 1 ? `${index + 1} / ${all.length}` : undefined
      }))
    ].sort((a, b) => a.createdAt - b.createdAt)
    // Entries already follow declaration order. A later completion time must not move a block.
    const timeline: (AssistantEntry[] | (typeof cards)[number])[] = []
    let next = 0
    for (const entry of entries) {
      while (next < cards.length && cards[next].createdAt < entry.createdAt) timeline.push(cards[next++])
      const previous = timeline.at(-1)
      if (
        entry.kind === 'answer' &&
        entry.replyGroupId &&
        Array.isArray(previous) &&
        previous[0].kind === 'answer' &&
        previous[0].replyGroupId === entry.replyGroupId
      ) {
        previous.push(entry)
      } else {
        timeline.push([entry])
      }
    }
    const messages: MessageListItem[] = []
    const partsByMessageId: Record<string, CherryMessagePart[]> = {}
    const rawItems = timeline.concat(cards.slice(next)).map((group) => {
      if (!Array.isArray(group)) return group
      const first = group[0]
      const id = `${topicId}:${first.id}`
      const parts: CherryMessagePart[] = group
        .filter((entry) => entry.text)
        .map((entry) => ({ type: 'text', text: entry.text }))
      const message = toMessageListItem(
        {
          id,
          role: first.kind === 'input' ? 'user' : 'assistant',
          parts,
          metadata: {
            createdAt: new Date(first.createdAt).toISOString(),
            status: 'success',
            messageSnapshot: first.messageSnapshot,
            modelId: first.modelId
          }
        },
        { topicId, assistantId: agent.id }
      )
      messages.push(message)
      partsByMessageId[id] = parts
      return { message, entries: group, parts }
    })
    type RawItem = (typeof rawItems)[number]
    type TimelineItem = Exclude<RawItem, WorkCardData> | { works: WorkCardData[] }
    const items: TimelineItem[] = []
    for (const item of rawItems) {
      if ('message' in item || 'approvalId' in item) {
        items.push(item)
      } else {
        const previous = items.at(-1)
        if (previous && 'works' in previous) previous.works.push(item)
        else items.push({ works: [item] })
      }
    }
    return { items, messages, partsByMessageId }
  }, [conversation, approvals.pending, topicId, agent.id])

  const latest = items.findLast((item) => 'message' in item && item.entries[0].kind === 'answer')
  const edition = useAppEdition()
  const { userProfile, openUserProfile } = useMessageHeaderCapabilities()
  const assistantAvatarSources = useMessageAuthorAvatarSources(messages, topicId)
  const avatar = getAgentAvatarFromConfiguration(agent.configuration, agent.avatarSrc)
  const menuConfig = useMessageMenuConfig()
  const { copyText, notifyError, notifySuccess, exportTableAsExcel } = useMessagePlatformActions()
  const { exportToNotes, exportMessageAsMarkdown, exportToWord } = useMessageExportActions({ exportToObsidian })

  const workByRef = useMemo(() => new Map(conversation.work.map((item) => [item.workRef, item])), [conversation.work])
  const listItems = useMemo(() => {
    const prefix: Array<{ loadEarlier: true } | { welcome: true }> = []
    if (conversation.hasMore && onLoadEarlier) prefix.push({ loadEarlier: true })
    if (welcome && !conversation.hasMore) prefix.push({ welcome: true })
    return prefix.length ? [...prefix, ...items] : items
  }, [conversation.hasMore, items, onLoadEarlier, welcome])

  type Row = (typeof listItems)[number]
  const keepMountedKeys = useMemo(
    () => [
      ...(welcome ? ['welcome'] : []),
      ...leasedMessageIds.map((id) => `message:${id}`),
      ...(approvals.pending ?? []).map(({ approvalId }) => requestKey(approvalId))
    ],
    [approvals.pending, leasedMessageIds, welcome]
  )
  const row = (item: Row) => {
    if ('loadEarlier' in item) {
      return (
        <div className="flex justify-center">
          <Button type="button" variant="ghost" size="sm" onClick={onLoadEarlier}>
            {t('personal_assistant.load_earlier')}
          </Button>
        </div>
      )
    }
    if ('welcome' in item) {
      return welcome
    }
    if ('message' in item) {
      const first = item.entries[0]
      const workspaceId = first.workspaceId
      return (
        <PublicMessage
          {...item}
          latest={item === latest}
          aiDisclaimer={item === latest && edition === 'cn' ? t('chat.input.ai_disclaimer') : undefined}
          workspaceLabel={workspaceId ? workspaceLabels.get(workspaceId) : undefined}
          referencedWork={first.workRef ? workByRef.get(first.workRef) : undefined}
          onPreviewWork={onPreview}
          onPreviewBrief={onPreviewBrief}
          sessionId={sessionId}
          acquireLease={acquireMessageMountLease}
          artifactScope={artifactScope}
          onRefresh={onRefresh}
        />
      )
    }
    if ('approvalId' in item) {
      return (
        <ApprovalCard
          approval={item}
          position={item.position}
          respond={(approved, updatedInput) => approvals.respond(item.approvalId, approved, updatedInput)}
          onPreviewWork={onPreview}
        />
      )
    }
    if (item.works.length > 1) {
      return (
        <WorkGroupCard
          works={item.works}
          previewRef={previewRef}
          pendingApprovalWorkRefs={pendingApprovalWorkRefs}
          workspaceLabels={workspaceLabels}
          artifactScope={artifactScope}
          onContinue={onContinue}
          onPreview={onPreview}
        />
      )
    }
    const single = item.works[0]
    return (
      <WorkRow
        work={single}
        selected={single.workRef === previewRef}
        hasPendingApproval={Boolean(pendingApprovalWorkRefs?.has(single.workRef))}
        artifactScope={artifactScope}
        workspaceLabel={
          single.workspaceId && workspaceLabels.size > 1 ? workspaceLabels.get(single.workspaceId) : undefined
        }
        onContinue={
          artifactScope === undefined || single.continuation?.coordinatorWorkspaceId === artifactScope
            ? onContinue
            : undefined
        }
        onPreview={onPreview}
      />
    )
  }

  return (
    <MessageContentProvider
      messages={messages}
      partsByMessageId={partsByMessageId}
      renderConfig={renderConfig}
      menuConfig={{ ...menuConfig, exportMenuOptions: { ...menuConfig.exportMenuOptions, markdown_reason: false } }}
      meta={{
        userProfile,
        assistantProfile: { id: agent.id, name: agent.name, avatar },
        authorAvatars: new Map([[agent.id, avatar]]),
        assistantAvatarSources
      }}
      actions={{
        copyText,
        notifyError,
        notifySuccess,
        exportTableAsExcel,
        openUserProfile,
        exportToNotes,
        exportMessageAsMarkdown,
        exportToWord
      }}>
      <MessagesContainer role="log" aria-label={t('personal_assistant.conversation')} className="min-h-0 flex-1">
        {approvals.error ? (
          <div role="alert" className="mx-auto flex shrink-0 items-center gap-2 px-6 text-sm text-muted-foreground">
            {t('personal_assistant.approval.load_error')}
            <Button size="sm" variant="ghost" onClick={() => void approvals.retry()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : null}
        <MessageVirtualList
          handleRef={listRef}
          topicId={topicId}
          items={listItems}
          getItemKey={(item) =>
            'loadEarlier' in item
              ? 'load-earlier'
              : 'welcome' in item
                ? 'welcome'
                : 'message' in item
                  ? `message:${item.entries[0].id}`
                  : 'approvalId' in item
                    ? requestKey(item.approvalId)
                    : item.works.length > 1
                      ? `work-group:${item.works[0].workRef}`
                      : `work:${item.works[0].workRef}`
          }
          keepMountedKeys={keepMountedKeys}
          topPadding={16}
          bottomPadding={insets?.contentBottomPadding}
          showScrollToBottomButton
          style={{ flex: 1, minHeight: 0, marginBottom: insets?.scrollerBottomMargin }}
          renderItem={(item) => (
            <NarrowLayout
              narrowMode={!forceWideLayout}
              withSidePadding
              className={
                'loadEarlier' in item
                  ? 'py-2'
                  : 'welcome' in item
                    ? 'py-1'
                    : 'approvalId' in item
                      ? 'py-2.5'
                      : !('message' in item)
                        ? 'py-1'
                        : undefined
              }>
              {row(item)}
            </NarrowLayout>
          )}
        />
      </MessagesContainer>
    </MessageContentProvider>
  )
}
