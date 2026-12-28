import { type CSSProperties, memo, use, useCallback, useEffect, useId, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { type MarkdownSource, ScrollArea } from '@cherrystudio/ui'
import { sourceCode, StreamFollow, StreamText } from '@renderer/components/StreamText'
import { useProjectionPart } from '@renderer/hooks/agent/useProjectionPart'
import type { CherryMessagePart } from '@shared/data/types/message'

import { CompactLivePreviewContext, useMessageDisclosureState } from '../hooks/useMessageDisclosureState'
import ChatMarkdown from '../markdown/ChatMarkdown'
import { useMessageRenderConfig } from '../MessageListProvider'
import { PlaceholderShimmerText } from './PlaceholderShimmerText'
import ThinkingEffect from './ThinkingEffect'
import { normalizeThinkingPreview, scanThinkingPreview, type ThinkingPreviewScanState } from './thinkingPreview'
import { useMinimumDisplayDuration } from './useMinimumDisplayDuration'
import { useScrollAnchor } from './useScrollAnchor'

const THINKING_PREVIEW_MIN_DURATION_MS = 1000
const THINKING_CONTENT_PANEL_BASE_CLASSNAME = 'mt-1.5 rounded-xl bg-muted text-[13px] leading-5 text-muted-foreground'
const THINKING_CONTENT_PANEL_CAPPED_CLASSNAME = `${THINKING_CONTENT_PANEL_BASE_CLASSNAME} max-h-[min(32rem,60dvh)] overflow-auto`

function getThinkingPreviewKey(preview: string): string {
  return preview
}

function shouldBypassThinkingPreviewStabilization(currentPreview: string): boolean {
  return !currentPreview
}

interface Props {
  /** Stable ID for heading prefix and block identity tracking */
  id: string
  /** Markdown content to render */
  content: string
  livePart?: CherryMessagePart
  /** Whether this block is currently streaming */
  isStreaming: boolean
  /** Whether to expose a one-line content preview in the title row */
  showTitlePreview?: boolean
}

interface ThinkingBlockContentProps {
  id: string
  content: string
  livePart?: CherryMessagePart
  isStreaming: boolean
}

export const ThinkingBlockContent = memo(
  ({ id, content: initialContent, livePart, isStreaming: initiallyStreaming }: ThinkingBlockContentProps) => {
    const part = useProjectionPart(id, livePart)
    const isStreaming = initiallyStreaming && (part?.type !== 'reasoning' || part.state === 'streaming')
    const content = part?.type === 'reasoning' ? part.text : initialContent
    const block = useMemo<MarkdownSource>(
      () => ({
        id,
        content,
        status: isStreaming ? 'streaming' : 'success'
      }),
      [id, content, isStreaming]
    )
    const { messageFont, fontSize } = useMessageRenderConfig()

    if (!content) return null

    return (
      <div
        className="relative text-muted-foreground [&_.markdown>p:only-child]:mb-0!"
        style={
          {
            '--markdown-foreground': 'var(--muted-foreground)',
            fontFamily: messageFont === 'serif' ? 'var(--font-family-serif)' : 'var(--font-family)',
            fontSize
          } as CSSProperties
        }>
        <StreamText source={content} live={isStreaming} settings={sourceCode} markdown>
          {(shown, busy) => (
            <ChatMarkdown block={{ ...block, content: shown, status: busy ? 'streaming' : 'success' }} />
          )}
        </StreamText>
      </div>
    )
  }
)
ThinkingBlockContent.displayName = 'ThinkingBlockContent'

const ThinkingBlock: React.FC<Props> = ({
  id,
  content: initialContent,
  livePart,
  isStreaming: initiallyStreaming,
  showTitlePreview = false
}) => {
  const part = useProjectionPart(id, livePart)
  const isStreaming = initiallyStreaming && (part?.type !== 'reasoning' || part.state === 'streaming')
  const content = part?.type === 'reasoning' ? part.text : initialContent
  const { thoughtAutoCollapse } = useMessageRenderConfig()
  const compactPreview = use(CompactLivePreviewContext)
  const [isExpanded, setIsExpanded, resetExpanded] = useMessageDisclosureState(
    `reasoning:${id}`,
    !compactPreview && !thoughtAutoCollapse
  )
  const contentId = useId()
  const contentRef = useRef<HTMLDivElement>(null)
  const [previousThoughtAutoCollapse, setPreviousThoughtAutoCollapse] = useMessageDisclosureState(
    `reasoning-preference:${id}`,
    thoughtAutoCollapse
  )
  const prevIsStreamingRef = useRef(isStreaming)
  useEffect(() => {
    const wasStreaming = prevIsStreamingRef.current
    prevIsStreamingRef.current = isStreaming
    // Only fold a thought the user actually opened. Writing `false` for an
    // untouched block leaves a phantom closed choice behind; in the compact
    // live preview (which skips preference tracking below) that choice would
    // survive even after auto-collapse is disabled before the full row mounts.
    if (!wasStreaming || isStreaming || !thoughtAutoCollapse || compactPreview || !isExpanded) return
    setIsExpanded(false)
  }, [compactPreview, isExpanded, isStreaming, setIsExpanded, thoughtAutoCollapse])

  const toggleExpanded = useCallback(() => {
    setIsExpanded((expanded) => !expanded)
  }, [setIsExpanded])

  const thinkingPreviewScanStateRef = useRef<ThinkingPreviewScanState | undefined>(undefined)
  const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()

  const isThinking = isStreaming
  const previewText = useMemo(
    () => (!isThinking && showTitlePreview ? normalizeThinkingPreview(content ?? '') : ''),
    [content, isThinking, showTitlePreview]
  )
  const thinkingPreviewScanResult = useMemo(
    () => (isThinking ? scanThinkingPreview(content ?? '', thinkingPreviewScanStateRef.current) : undefined),
    [content, isThinking]
  )
  const nextStreamingPreview = thinkingPreviewScanResult?.preview ?? ''
  const streamingPreviewText = useMinimumDisplayDuration(nextStreamingPreview, {
    enabled: isThinking,
    getKey: getThinkingPreviewKey,
    minimumDurationMs: THINKING_PREVIEW_MIN_DURATION_MS,
    shouldBypass: shouldBypassThinkingPreviewStabilization
  })

  useEffect(() => {
    thinkingPreviewScanStateRef.current = thinkingPreviewScanResult?.state
  }, [thinkingPreviewScanResult])

  useEffect(() => {
    if (compactPreview) return
    if (previousThoughtAutoCollapse !== thoughtAutoCollapse) {
      resetExpanded()
    }
    setPreviousThoughtAutoCollapse(thoughtAutoCollapse)
  }, [compactPreview, previousThoughtAutoCollapse, resetExpanded, setPreviousThoughtAutoCollapse, thoughtAutoCollapse])

  if (!content) {
    return null
  }

  return (
    <div
      data-expands-down
      ref={anchorRef}
      data-ui="part:message-reasoning"
      className="message-thought-container group/thought relative mb-0.5 max-w-full">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        aria-controls={contentId}
        className="w-full rounded border-0 bg-transparent p-0 text-left focus-visible:bg-accent/50"
        onClick={() => withScrollAnchor(toggleExpanded)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            withScrollAnchor(toggleExpanded)
          }
        }}>
        <ThinkingEffect
          thinkingTimeText={<ThinkingTimeSeconds isThinking={isThinking} />}
          isExpanded={isExpanded}
          trailing={
            isThinking ? (
              streamingPreviewText ? (
                <span
                  aria-hidden="true"
                  className="min-w-0 flex-1 overflow-hidden text-[13px] leading-5 whitespace-nowrap text-muted-foreground">
                  {streamingPreviewText}
                </span>
              ) : null
            ) : showTitlePreview && previewText ? (
              <span
                aria-hidden="true"
                className="min-w-0 flex-1 truncate text-[13px] leading-5 whitespace-nowrap text-muted-foreground">
                {previewText}
              </span>
            ) : null
          }
        />
      </div>
      <ScrollArea
        viewportProps={{
          ref: contentRef,
          id: contentId
        }}

        hidden={!isExpanded}
        type="auto"
        contentProps={{ className: 'px-4 py-3' }}
        className={isStreaming ? THINKING_CONTENT_PANEL_CAPPED_CLASSNAME : THINKING_CONTENT_PANEL_BASE_CLASSNAME}>
        <ThinkingBlockContent id={id} content={content} isStreaming={isStreaming} />
      </ScrollArea>
      {isStreaming && isExpanded && <StreamFollow viewport={contentRef} />}
    </div>
  )
}

const ThinkingTimeSeconds = memo(({ isThinking }: { isThinking: boolean }) => {
  const { t } = useTranslation()

  if (isThinking) {
    return (
      <PlaceholderShimmerText data-testid="thinking-loading-indicator">
        {t('message.tools.placeholder.thinking')}
      </PlaceholderShimmerText>
    )
  }
  return t('common.reasoning_content')
})

export default memo(ThinkingBlock)
