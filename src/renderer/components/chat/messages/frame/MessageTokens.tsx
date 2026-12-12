import { ChartColumn } from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { useInfiniteFlatItems, useInfiniteQuery } from '@renderer/data/hooks/useDataApi'

import { isHiddenPart } from '../blocks/messagePartPresentation'
import { useMessageParts } from '../blocks/MessagePartsContext'
import { useMessageListMeta } from '../MessageListProvider'
import type { MessageListItem } from '../types'
import { getMessageModelTokensPerSecond, getMessageTokenUsage } from './messagePerformance'
import MessageTokenDetailsCard from './MessageTokenDetailsCard'

interface MessageTokensProps {
  message: MessageListItem
}

function TokenDetailsPopover({
  label,
  throughputLabel,
  children,
  compact = false
}: {
  label: string
  throughputLabel?: string
  children: ReactNode
  compact?: boolean
}) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<'closed' | 'preview' | 'pinned'>('closed')
  const previewTimer = useRef<number | undefined>(undefined)
  const trigger = useRef<HTMLButtonElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const contentId = useId()
  const open = mode !== 'closed'

  const clearPreviewTimer = () => window.clearTimeout(previewTimer.current)
  useEffect(() => clearPreviewTimer, [])

  const schedulePreview = (visible: boolean) => {
    clearPreviewTimer()
    if (mode === 'pinned' || visible === open) return
    previewTimer.current = window.setTimeout(() => setMode(visible ? 'preview' : 'closed'), visible ? 200 : 100)
  }

  const handleOpenChange = (nextOpen: boolean) => {
    clearPreviewTimer()
    setMode(nextOpen ? 'pinned' : 'closed')
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        ref={trigger}
        aria-label={throughputLabel ? `${label} · ${throughputLabel}` : label}
        aria-describedby={mode === 'preview' ? contentId : undefined}
        className="message-tokens shrink-0 cursor-pointer select-text rounded-sm text-right text-muted-foreground text-xs tabular-nums leading-5 transition-colors duration-150 hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:underline focus-visible:outline-none"
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') schedulePreview(true)
        }}
        onPointerLeave={() => schedulePreview(false)}
        onFocus={() => schedulePreview(true)}
        onBlur={() => schedulePreview(false)}
        onClick={(event) => {
          event.stopPropagation()
          if (mode !== 'preview') return
          // A click on a preview pins the existing card instead of toggling it closed.
          event.preventDefault()
          handleOpenChange(true)
          if (event.detail === 0) content.current?.focus({ preventScroll: true })
        }}>
        <ChartColumn aria-hidden size={20} className="hidden p-[3px] text-current @max-[14rem]/message-meta:block" />
        <span className="@max-[14rem]/message-meta:hidden">{label}</span>
        {throughputLabel && <span className="@max-[20rem]/message-meta:hidden"> · {throughputLabel}</span>}
      </PopoverTrigger>
      <PopoverContent
        ref={content}
        aria-label={t('chat.message.token_details.usage')}
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className={
          compact
            ? 'w-fit p-3 text-xs tabular-nums'
            : 'max-h-(--radix-popover-content-available-height) w-[28rem] max-w-(--radix-popover-content-available-width) overflow-y-auto p-0'
        }
        onPointerEnter={clearPreviewTimer}
        onPointerLeave={() => schedulePreview(false)}
        onClick={(event) => event.stopPropagation()}
        onFocus={() => handleOpenChange(true)}
        onOpenAutoFocus={(event) => {
          if (mode === 'preview') event.preventDefault()
        }}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={() => {
          if (mode === 'pinned') trigger.current?.focus({ preventScroll: true })
        }}>
        <div id={contentId}>{children}</div>
      </PopoverContent>
    </Popover>
  )
}

function AssistantTokenDetails({ message, showThroughput }: { message: MessageListItem; showThroughput: boolean }) {
  const [showMoreDetails, setShowMoreDetails] = useState(false)
  const messageKind = useMessageListMeta().aiUsageMessageKind ?? 'chat'
  const { pages, isLoading, isRefreshing, hasNext, loadNext } = useInfiniteQuery('/ai-usage-records', {
    enabled: message.stats?.runtimeTiming !== undefined,
    query: {
      messageKind,
      messageId: message.sourceMessageId ?? message.id,
      sortBy: 'createdAt',
      sortOrder: 'asc'
    },
    limit: 200
  })
  const records = useInfiniteFlatItems(pages)
  const requestedPageCountRef = useRef(1)

  useEffect(() => {
    if (!showMoreDetails) {
      requestedPageCountRef.current = pages.length
      return
    }
    if (isRefreshing || !hasNext || requestedPageCountRef.current > pages.length) return

    requestedPageCountRef.current = pages.length + 1
    loadNext()
  }, [hasNext, isRefreshing, loadNext, pages.length, showMoreDetails])

  return (
    <MessageTokenDetailsCard
      message={message}
      showThroughput={showThroughput}
      records={records}
      showMoreDetails={showMoreDetails}
      isLoadingDetails={isLoading || isRefreshing}
      onShowMoreDetailsChange={setShowMoreDetails}
    />
  )
}

const MessageTokens: FC<MessageTokensProps> = ({ message }) => {
  const { t, i18n } = useTranslation()
  const parts = useMessageParts(message.id)
  const { aiUsageMessageKind } = useMessageListMeta()
  const stats = message.stats
  const compactFormatter = useMemo(
    () =>
      new Intl.NumberFormat(i18n.resolvedLanguage, {
        notation: 'compact',
        maximumFractionDigits: 1
      }),
    [i18n.resolvedLanguage]
  )
  const decimalFormatter = useMemo(
    () => new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 1 }),
    [i18n.resolvedLanguage]
  )

  const totalTokens =
    (stats ? getMessageTokenUsage(stats).totalTokens : undefined) ?? message.localTurnUsage?.usage.totalTokens
  const hasDetails =
    message.role === 'assistant' &&
    !!(
      stats?.costs?.length ||
      stats?.requestCount ||
      stats?.estimatedRequestCount ||
      stats?.unpricedRequestCount ||
      stats?.providerPerformance ||
      stats?.runtimeTiming ||
      stats?.timeFirstTokenMs !== undefined ||
      stats?.timeCompletionMs !== undefined ||
      stats?.timeThinkingMs !== undefined
    )
  if (totalTokens === undefined && !hasDetails) return null

  const tokenLabel =
    totalTokens === undefined
      ? t(stats?.costs?.length ? 'chat.message.token_details.cost' : 'chat.message.token_details.more_details')
      : t('chat.message.token_details.tokens', { value: compactFormatter.format(totalTokens) })

  if (message.role === 'user' && totalTokens !== undefined) {
    return (
      <TokenDetailsPopover label={tokenLabel} compact>
        {t('chat.message.token_details.tokens', { value: decimalFormatter.format(totalTokens) })}
      </TokenDetailsPopover>
    )
  }

  if (message.role === 'assistant') {
    const showThroughput =
      aiUsageMessageKind === 'agent-session' ||
      parts.some((part) =>
        part.type === 'text'
          ? !!part.text.trim()
          : part.type !== 'reasoning' &&
            !isHiddenPart(part) &&
            part.type !== 'data-error' &&
            part.type !== 'data-compaction-anchor'
      )
    const tokensPerSecond = stats && showThroughput ? getMessageModelTokensPerSecond(stats) : undefined
    const throughputLabel =
      tokensPerSecond === undefined
        ? undefined
        : t('chat.message.token_details.tokens_per_second_value', {
            value: decimalFormatter.format(tokensPerSecond)
          })
    return (
      <TokenDetailsPopover label={tokenLabel} throughputLabel={throughputLabel}>
        <AssistantTokenDetails message={message} showThroughput={showThroughput} />
      </TokenDetailsPopover>
    )
  }

  return null
}

export default MessageTokens
