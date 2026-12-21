import { isEqual } from 'es-toolkit'
import { FileSymlink } from 'lucide-react'
import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { useChatBottomOverlayInset } from '@renderer/components/chat/layout/ChatViewportInsetContext'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import MainTextBlock from '@renderer/components/chat/messages/blocks/MainTextBlock'
import MessageContent from '@renderer/components/chat/messages/frame/MessageContent'
import MessageFrame from '@renderer/components/chat/messages/frame/MessageFrame'
import { useMessageAuthorAvatarSources } from '@renderer/components/chat/messages/hooks/useMessageAuthorAvatarSources'
import { useMessageExportActions } from '@renderer/components/chat/messages/hooks/useMessageExportActions'
import { useMessageHeaderCapabilities } from '@renderer/components/chat/messages/hooks/useMessageHeaderCapabilities'
import { useMessageListRenderConfig } from '@renderer/components/chat/messages/hooks/useMessageListRenderConfig'
import { useMessageMenuConfig } from '@renderer/components/chat/messages/hooks/useMessageMenuConfig'
import { useMessagePlatformActions } from '@renderer/components/chat/messages/hooks/useMessagePlatformActions'
import { MessagesContainer } from '@renderer/components/chat/messages/layout/shared'
import { useMessageMountLeases } from '@renderer/components/chat/messages/list/MessageMountLeaseContext'
import { MessageVirtualList } from '@renderer/components/chat/messages/list/MessageVirtualList'
import { MessageContentProvider } from '@renderer/components/chat/messages/MessageContentProvider'
import { MessageGenUiContent } from '@renderer/components/chat/messages/tools/genUi/MessageGenUi'
import { isKnownNavigationPath, NavigateToolInline } from '@renderer/components/chat/messages/tools/NavigateTool'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import { toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { StreamWait } from '@renderer/components/StreamText'
import { dataApiService } from '@renderer/data/DataApiService'
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { ExportMessagesToObsidian } from '@renderer/types/messageExport'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AssistantConversation, AssistantEntry, WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { CherryMessagePart } from '@shared/data/types/message'

import { ApprovalCard, type usePersonalAssistantApprovals } from './PersonalAssistantApprovals'
import { AttachmentButtons, WorkCard } from './WorkCard'

const exportToObsidian: ExportMessagesToObsidian = async (title, messages) => {
  const { default: popup } = await import('@renderer/components/ObsidianExportPopup')
  return popup.show({ title, messages, processingMethod: '1' })
}

function AssistantWait({ activity }: { activity?: string }) {
  const { t } = useTranslation()
  const label = activity?.trim() && !/[\r\n\u2028\u2029]/.test(activity) ? activity : ''
  const limit = useRef<HTMLSpanElement>(null)
  const phrase = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const box = limit.current
    const text = phrase.current
    if (!box || !text) return
    const measure = () => {
      text.style.visibility =
        text.getBoundingClientRect().width > box.getBoundingClientRect().width ? 'hidden' : 'visible'
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    observer.observe(text)
    return () => observer.disconnect()
  }, [label])
  return (
    <div
      className="flex w-full items-center text-sm text-muted-foreground"
      role="status"
      aria-label={t('personal_assistant.working')}>
      <div aria-hidden className="peer shrink-0">
        <StreamWait label="" />
      </div>
      {label ? (
        <span ref={limit} className="min-w-0 max-w-[14em] flex-1 overflow-hidden peer-empty:hidden">
          <span ref={phrase} dir="auto" className="inline-block whitespace-pre">
            {label}
          </span>
        </span>
      ) : null}
    </div>
  )
}

type MessageScope = {
  sessionId: string
  acquireLease: (id: string) => () => void
  artifactScope?: string
  onRefresh?: () => void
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
      if (result.mode === 'blocked') toast.error(t('personal_assistant.send_error'))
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

type PublicRow = { message: MessageListItem; entries: AssistantEntry[] }

const PublicMessage = memo(function PublicMessage({
  message,
  entries,
  latest,
  aiDisclaimer,
  ...scope
}: PublicRow & MessageScope & { latest: boolean; aiDisclaimer?: string }) {
  const { t } = useTranslation()
  const first = entries[0]
  const custom =
    entries.length > 1 || first.attachments.length || first.workspaceFiles?.length || first.genUi || first.navigation
  const content = custom ? (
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
  ) : undefined
  return (
    <div data-ui="chat.message" data-message-id={first.id}>
      <MessageFrame
        message={message}
        showModelIdentity
        isLatestAssistantMessage={latest}
        aiDisclaimer={aiDisclaimer}
        hideMenuBar={!entries.some((entry) => entry.text.trim())}
        contentSlot={content}
      />
      {first.kind === 'input' && first.state === 'processing' ? <AssistantWait activity={first.activity} /> : null}
      {first.state === 'retry' ? (
        <span className="text-xs text-muted-foreground" role="status">
          {t('personal_assistant.retry_hint')}
        </span>
      ) : null}
    </div>
  )
})

export default function CoordinatorTimeline({
  sessionId,
  agent,
  references,
  conversation,
  approvals,
  workspaceLabels,
  artifactScope,
  onRefresh,
  onContinue,
  onPreview
}: {
  agent: AgentEntity
  references: ReadonlyMap<string, string>
  conversation: AssistantConversation
  approvals: ReturnType<typeof usePersonalAssistantApprovals>
  workspaceLabels: ReadonlyMap<string, string>
  onContinue: (work: WorkCardData) => void
  onPreview: (workRef: string) => void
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
    const items = timeline.concat(cards.slice(next)).map((group) => {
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
      return { message, entries: group }
    })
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

  type Row = (typeof items)[number]
  const keepMountedKeys = useMemo(
    () => [
      ...leasedMessageIds.map((id) => `message:${id}`),
      ...(approvals.pending ?? []).map(({ approvalId }) => `request:${approvalId}`)
    ],
    [approvals.pending, leasedMessageIds]
  )
  const row = (item: Row) => {
    if ('message' in item) {
      return (
        <PublicMessage
          {...item}
          latest={item === latest}
          aiDisclaimer={item === latest && edition === 'cn' ? t('chat.input.ai_disclaimer') : undefined}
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
    return (
      <WorkCard
        work={item}
        reference={references.get(item.workRef)}
        artifactScope={artifactScope}
        workspaceLabel={item.workspaceId ? workspaceLabels.get(item.workspaceId) : undefined}
        onContinue={
          artifactScope === undefined || item.continuation?.coordinatorWorkspaceId === artifactScope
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
          topicId={topicId}
          items={items}
          getItemKey={(item) =>
            'message' in item
              ? `message:${item.entries[0].id}`
              : 'approvalId' in item
                ? `request:${item.approvalId}`
                : `work:${item.workRef}`
          }
          keepMountedKeys={keepMountedKeys}
          bottomPadding={insets?.contentBottomPadding}
          showScrollToBottomButton
          style={{ flex: 1, minHeight: 0, marginBottom: insets?.scrollerBottomMargin }}
          renderItem={(item) => (
            <NarrowLayout
              narrowMode={renderConfig.narrowMode && !forceWideLayout}
              withSidePadding
              className={'message' in item ? undefined : 'py-2.5'}>
              {row(item)}
            </NarrowLayout>
          )}
        />
      </MessagesContainer>
    </MessageContentProvider>
  )
}
