import { isEqual } from 'es-toolkit'
import { FileSymlink } from 'lucide-react'
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { useChatBottomOverlayInset } from '@renderer/components/chat/layout/ChatViewportInsetContext'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import MainTextBlock from '@renderer/components/chat/messages/blocks/MainTextBlock'
import MessageErrorBoundary from '@renderer/components/chat/messages/frame/MessageErrorBoundary'
import { MessageUserLayout } from '@renderer/components/chat/messages/frame/MessageUserLayout'
import { useMessageDisclosureState } from '@renderer/components/chat/messages/hooks/useMessageDisclosureState'
import { useMessageListRenderConfig } from '@renderer/components/chat/messages/hooks/useMessageListRenderConfig'
import { MessageBody, MessagesContainer } from '@renderer/components/chat/messages/layout/shared'
import { useMessageMountLeases } from '@renderer/components/chat/messages/list/MessageMountLeaseContext'
import { MessageVirtualList } from '@renderer/components/chat/messages/list/MessageVirtualList'
import {
  MessageListRenderConfigContext,
  useMessageRenderConfig
} from '@renderer/components/chat/messages/MessageListProvider'
import { MessageGenUiContent } from '@renderer/components/chat/messages/tools/genUi/MessageGenUi'
import { isKnownNavigationPath, NavigateToolInline } from '@renderer/components/chat/messages/tools/NavigateTool'
import { StreamWait } from '@renderer/components/StreamText'
import { dataApiService } from '@renderer/data/DataApiService'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { AssistantConversation, AssistantEntry, WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import { ApprovalCard, type usePersonalAssistantApprovals } from './PersonalAssistantApprovals'
import { AttachmentButtons, WorkCard } from './WorkCard'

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
  sessionId,
  acquireLease,
  artifactScope,
  onRefresh
}: { entry: AssistantEntry } & MessageScope) {
  const { t } = useTranslation()
  const [sending, setSending] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const inScope = artifactScope === undefined || entry.workspaceId === undefined || artifactScope === entry.workspaceId
  const interactive = inScope && !sending && !!onRefresh
  const send = async (text: string) => {
    if (!interactive) return
    const release = acquireLease(entry.id)
    setSending(true)
    try {
      const current =
        artifactScope === undefined
          ? await dataApiService.get('/pa/conversation')
          : await dataApiService.get('/pa/conversation', { query: { coordinatorWorkspaceId: artifactScope } })
      if (!container.current) return
      const source = current.entries.find(({ id }) => id === entry.id)
      if (!source || source.workspaceId !== entry.workspaceId || !isEqual(source.genUi, entry.genUi)) {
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

const PublicMessage = memo(function PublicMessage({ entry, ...scope }: { entry: AssistantEntry } & MessageScope) {
  const { t } = useTranslation()
  const { messageStyle, userMessageDefaultExpanded } = useMessageRenderConfig()
  const input = entry.kind === 'input'
  const [expanded, setExpanded] = useMessageDisclosureState(
    input ? 'text' : undefined,
    userMessageDefaultExpanded,
    `pa:${scope.sessionId}:${entry.id}`
  )
  const body = (
    <div data-ui="chat.message" data-message-id={entry.id} className="flex w-full min-w-0 flex-col gap-2">
      {entry.attachments.length ? <AttachmentButtons source={entry} artifactScope={scope.artifactScope} /> : null}
      {entry.workspaceFiles?.map((filename, index) => (
        <span key={index} className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <FileSymlink aria-hidden className="size-4" />
          {filename}
        </span>
      ))}
      {entry.text ? (
        <MessageBody bubble={input && messageStyle === 'bubble'}>
          <MainTextBlock
            id={entry.id}
            content={entry.text}
            role={input ? 'user' : 'assistant'}
            isStreaming={false}
            userContentExpanded={input ? expanded : undefined}
            onUserContentExpandedChange={input ? setExpanded : undefined}
          />
        </MessageBody>
      ) : null}
      {entry.genUi ? <PublicGenUi entry={entry} {...scope} /> : null}
      {entry.navigation && isKnownNavigationPath(entry.navigation.path) ? (
        <NavigateToolInline input={entry.navigation} onNavigate={({ path, query }) => openRoute(path, query)} />
      ) : null}
    </div>
  )
  return (
    <MessageErrorBoundary>
      {input ? <MessageUserLayout>{body}</MessageUserLayout> : body}
      {input && entry.state === 'processing' ? <AssistantWait activity={entry.activity} /> : null}
      {entry.state === 'retry' ? (
        <span className="text-xs text-muted-foreground" role="status">
          {t('personal_assistant.retry_hint')}
        </span>
      ) : null}
    </MessageErrorBoundary>
  )
})

export default function CoordinatorTimeline({
  sessionId,
  references,
  conversation,
  approvals,
  workspaceLabels,
  artifactScope,
  onRefresh,
  onContinue,
  onPreview
}: {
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
  const items = useMemo(() => {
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
    const timeline: (AssistantEntry | (typeof cards)[number])[] = []
    let next = 0
    for (const entry of entries) {
      while (next < cards.length && cards[next].createdAt < entry.createdAt) timeline.push(cards[next++])
      timeline.push(entry)
    }
    return timeline.concat(cards.slice(next))
  }, [conversation, approvals.pending])

  type Row = (typeof items)[number]
  const keepMountedKeys = useMemo(
    () => [
      ...leasedMessageIds.map((id) => `message:${id}`),
      ...(approvals.pending ?? []).map(({ approvalId }) => `request:${approvalId}`)
    ],
    [approvals.pending, leasedMessageIds]
  )
  const row = (item: Row) => {
    if ('kind' in item) {
      return (
        <PublicMessage
          entry={item}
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
    <MessageListRenderConfigContext value={renderConfig}>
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
          topicId={`pa:${sessionId}`}
          items={items}
          getItemKey={(item) =>
            'kind' in item
              ? `message:${item.id}`
              : 'approvalId' in item
                ? `request:${item.approvalId}`
                : `work:${item.workRef}`
          }
          keepMountedKeys={keepMountedKeys}
          bottomPadding={insets?.contentBottomPadding}
          showScrollToBottomButton
          style={{ flex: 1, minHeight: 0, marginBottom: insets?.scrollerBottomMargin }}
          renderItem={(item) => (
            <NarrowLayout narrowMode={renderConfig.narrowMode && !forceWideLayout} withSidePadding className="py-2.5">
              {row(item)}
            </NarrowLayout>
          )}
        />
      </MessagesContainer>
    </MessageListRenderConfigContext>
  )
}
