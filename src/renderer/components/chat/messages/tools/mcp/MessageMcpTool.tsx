import { ShieldCheck } from 'lucide-react'
import type { ComponentPropsWithoutRef, FC } from 'react'
import { memo, use, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { McpTaskDetail, McpTaskStatus } from '@cherrystudio/protocol/domain/mcp'
import { Button, CircularProgress, Flex, Tooltip } from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { McpComposerContext } from '@renderer/components/mcp/McpComposerContext'
import { McpTaskRespondDialog } from '@renderer/components/mcp/McpTaskRespondDialog'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import { useTimer } from '@renderer/hooks/useTimer'
import { useToolResult } from '@renderer/hooks/useToolResult'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import type { DeferredToolOutput, DeferredToolResultRef } from '@shared/ai/transport'

import { CompactLivePreviewContext } from '../../hooks/useMessageDisclosureState'
import {
  useMessageRenderConfig,
  useOptionalMessageListActions,
  useOptionalMessageListTopicId,
  useOptionalMessageListUiSelectors
} from '../../MessageListProvider'
import { ToolRowFrame } from '../frame/ToolRowFrame'
import { parseCallToolResult } from '../model/normalizeToolOutput'
import {
  MAX_ARG_ARRAY_ITEMS,
  MAX_ARG_OBJECT_KEYS,
  MAX_ARG_VALUE_LENGTH,
  parsePartialToolInput
} from '../model/textBudget'
import { toolDisplayTitle } from '../model/toolCallView'
import { getToolCallRawOutput, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { ArgKey, ArgsSection, ArgsSectionTitle, ArgsTable, ArgValue, ResponseSection } from '../shared/ArgsTable'
import { DeferredToolDetails } from '../shared/DeferredToolDetails'
import { ToolText } from '../shared/GenericTools'
import { ToolStatusIndicator, toolPhaseToStatus } from '../shared/GenericTools'
import {
  type ExtractedMcpResultMedia,
  extractMcpResultMedia,
  filterPromotedMcpResultMedia,
  filterRemainingMcpResultMedia,
  hasMcpResultMedia,
  shouldPreviewDeferredToolMedia
} from '../shared/mcpResultMedia'
import { McpResultMediaPreview } from '../shared/McpResultMediaPreview'
import { ToolIdentity } from '../shared/ToolIdentity'
import { ToolResultLinkList } from '../shared/ToolResultLinkList'
import { getToolResultLinks, type ToolResultLinkData } from '../shared/toolResultLinks'
import { truncateOutput } from '../shared/truncateOutput'
import { extractProjectedToolMediaRef, useToolCallPreview } from '../useToolCallPreview'
import { type DetachedMcpTaskRef, parseDetachedMcpTask } from './mcpTaskCard'

interface Props {
  view: ToolCallView
  responseText?: string
}

const TOOL_RESPONSE_RENDER_DELAY_MS = 40
const TOOL_ARGS_RENDER_DELAY_MS = 120
const TOOL_RESPONSE_HIGHLIGHT_DELAY_MS = 220
const logger = loggerService.withContext('MessageTools')

function detachedTaskLabelKey(status: McpTaskStatus): string {
  switch (status) {
    case 'working':
      return 'settings.mcp.tasks.working'
    case 'input_required':
      return 'settings.mcp.tasks.input_required'
    case 'completed':
      return 'settings.mcp.tasks.completed'
    case 'failed':
      return 'settings.mcp.tasks.failed'
    case 'cancelled':
      return 'settings.mcp.tasks.cancelled'
  }
}

const DetachedMcpTaskRow: FC<{ initial: DetachedMcpTaskRef }> = ({ initial }) => {
  const { t } = useTranslation()
  const topicId = useOptionalMessageListTopicId()
  const sessionId = topicId && isAgentSessionTopic(topicId) ? extractAgentSessionId(topicId) : undefined
  const { data: detail, refetch } = useQuery('/mcp-tasks/:id', {
    params: { id: initial.taskId },
    query: sessionId ? { sessionId } : undefined
  })
  useDataChange('/mcp-tasks/:id', () => void refetch(), {
    routeParams: { id: initial.taskId }
  })
  const host = use(McpComposerContext)
  const [reviewDetail, setReviewDetail] = useState<McpTaskDetail | null>(null)
  const [busy, setBusy] = useState(false)

  const status = detail?.status ?? initial.status
  const statusMessage = detail ? detail.statusMessage : initial.statusMessage
  const errorText = detail?.errorText ?? null

  const openRespond = async () => {
    setBusy(true)
    try {
      const fresh = await dataApiService.get(`/mcp-tasks/${initial.taskId}`, { query: { sessionId } })
      if (!fresh || fresh.status !== 'input_required' || fresh.id !== initial.taskId) return
      if (host && fresh.topicId && fresh.questionDigest) {
        if (fresh.topicId === topicId) host.requestTask(fresh)
        return
      }
      setReviewDetail(fresh)
    } catch (error) {
      logger.warn('Failed to inspect detached MCP task', error as Error)
    } finally {
      setBusy(false)
    }
  }

  const cancelTask = async () => {
    setBusy(true)
    try {
      await ipcApi.request('mcp.task.cancel', { taskId: initial.taskId, sessionId })
      void refetch()
    } catch (error) {
      logger.warn('Failed to cancel detached MCP task', error as Error)
    } finally {
      setBusy(false)
    }
  }

  const active = status === 'working' || status === 'input_required'
  const detailText = errorText ?? statusMessage

  return (
    <>
      <div
        className="mt-1.5 flex items-center justify-between gap-2 py-1 text-xs"
        data-testid={`detached-mcp-task-${initial.taskId}`}>
        <div className="flex min-w-0 items-center gap-2">
          <span className={status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>
            {t(detachedTaskLabelKey(status))}
          </span>
          {detailText && <span className="truncate text-muted-foreground">{detailText}</span>}
        </div>
        {active && (
          <div className="flex shrink-0 items-center gap-1.5">
            {status === 'input_required' && (
              <Button type="button" size="sm" variant="default" disabled={busy} onClick={() => void openRespond()}>
                {t('settings.mcp.tasks.respond')}
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void cancelTask()}>
              {t('settings.mcp.tasks.cancel')}
            </Button>
          </div>
        )}
      </div>
      {reviewDetail && <McpTaskRespondDialog detail={reviewDetail} onClose={() => setReviewDetail(null)} />}
    </>
  )
}

const MessageMcpTool: FC<Props> = ({ view: originalView, responseText }) => {
  const { view, deferredOutput, previewTruncated } = useToolCallPreview(
    originalView,
    shouldPreviewDeferredToolMedia(originalView)
  )
  const rawOutput = getToolCallRawOutput(view)
  const [copiedMap, setCopiedMap] = useState<Record<string, boolean>>({})
  const { t } = useTranslation()
  const { messageFont, fontSize } = useMessageRenderConfig()
  const [progress, setProgress] = useState<number>(0)
  const [taskStatusMessage, setTaskStatusMessage] = useState<string | null>(null)
  const { setTimeoutTimer } = useTimer()
  const actions = useOptionalMessageListActions('tool')
  const copyText = actions?.copyText
  const notifyError = actions?.notifyError
  const subscribeToolProgress = actions?.subscribeToolProgress
  const currentTopicId = useOptionalMessageListTopicId()
  const { isToolAutoApproved } = useOptionalMessageListUiSelectors() ?? {}

  const { id, identity, input, execution, approval } = view
  const isWaitingApproval = execution.phase === 'awaiting-approval'
  const autoApproved =
    identity.mcp && isToolAutoApproved
      ? isToolAutoApproved({
          id: `${identity.mcp.serverId}__${identity.wireName}`,
          serverId: identity.mcp.serverId,
          name: identity.mcp.toolName
        })
      : false
  const isDone = execution.phase === 'done'
  const isError = isToolCallError(view)
  const isStreaming = execution.phase === 'streaming-input'
  const partialArguments = execution.phase === 'streaming-input' ? execution.partialInput : undefined

  useEffect(() => {
    const unsubscribe = subscribeToolProgress?.(id, setProgress, currentTopicId)
    return () => {
      setProgress(0)
      unsubscribe?.()
    }
  }, [currentTopicId, id, subscribeToolProgress])

  useIpcOn('mcp.tool.call_progress', (data) => {
    if (data.topicId && currentTopicId && data.topicId !== currentTopicId) return
    if (data.callId === id && data.statusMessage !== undefined) {
      setTaskStatusMessage(data.statusMessage || null)
    }
  })

  useEffect(() => {
    if (isDone || isError) setTaskStatusMessage(null)
  }, [isDone, isError])

  const detachedTaskRef = useMemo(
    () => (isDone || isError ? parseDetachedMcpTask(rawOutput) : null),
    [isDone, isError, rawOutput]
  )
  const inlineMedia = useMemo(
    () => (isDone ? extractMcpResultMedia(rawOutput, { hasError: isError, truncated: previewTruncated }) : undefined),
    [isDone, isError, previewTruncated, rawOutput]
  )
  const promotedMedia = useMemo(
    () => (inlineMedia ? filterPromotedMcpResultMedia(inlineMedia) : undefined),
    [inlineMedia]
  )
  const bodyMedia = useMemo(() => (inlineMedia ? filterRemainingMcpResultMedia(inlineMedia) : undefined), [inlineMedia])

  if (isWaitingApproval) {
    return null
  }

  const copyContent = async (toolId: string) => {
    if (!copyText) return
    try {
      let response = rawOutput
      const fullRef = deferredOutput?.$deferredToolResult ?? extractProjectedToolMediaRef(rawOutput)
      if (fullRef) {
        const result = await ipcApi.request('ai.tool.get_result', {
          ...fullRef,
          purpose: 'full'
        })
        if (result.status !== 'ready' || result.purpose !== 'full') throw new Error(result.status)
        response = result.output
      }
      await copyText(JSON.stringify({ params: input, response }, null, 2), {
        successMessage: t('message.copied')
      })
      setCopiedMap((prev) => ({ ...prev, [toolId]: true }))
      setTimeoutTimer('copyContent', () => setCopiedMap((prev) => ({ ...prev, [toolId]: false })), 2000)
    } catch (error) {
      logger.error('Failed to copy tool response:', error as Error)
      notifyError?.(t('message.copy.failed'))
    }
  }

  const compactPreview = use(CompactLivePreviewContext)
  const hasAnyMedia = inlineMedia !== undefined && hasMcpResultMedia(inlineMedia)
  const showPromotedMedia = !compactPreview && promotedMedia !== undefined && hasMcpResultMedia(promotedMedia)
  const showBodyMedia = bodyMedia !== undefined && hasMcpResultMedia(bodyMedia)
  const deniedApproval =
    approval ??
    (execution.phase === 'denied'
      ? { approved: false, ...(execution.reason ? { reason: execution.reason } : {}) }
      : undefined)

  return (
    <ToolContainer>
      <ToolRowFrame
        phase={execution.phase}
        variant="light"
        chevron="always"
        disclosureKey={`mcp:${id}`}
        defaultExpanded={!compactPreview && isStreaming}
        preview={showPromotedMedia ? <McpResultMediaPreview media={promotedMedia} /> : undefined}
        approval={deniedApproval}
        contentTestId={`collapse-content-${id}`}
        className="message-tools-container border-none [--status-color-error:var(--muted-foreground)] [--status-color-invoking:var(--primary)] [--status-color-success:var(--primary)] [--status-color-warning:var(--warning)]"
        header={
          <MessageTitleLabel>
            <TitleContent>
              <ToolName className="min-w-0 items-center gap-1">
                <ToolIdentity identity={identity} label={toolDisplayTitle(identity, t)} />
                {!isDone && !isError && taskStatusMessage && (
                  <span className="truncate text-xs font-normal text-muted-foreground">· {taskStatusMessage}</span>
                )}
              </ToolName>
              <TitleActions>
                {!isDone && !isError && progress > 0 ? (
                  <CircularProgress value={Number((progress * 100)?.toFixed(0))} size={13} strokeWidth={2} />
                ) : (
                  (!isDone || isError || deferredOutput) && (
                    <ToolStatusIndicator status={toolPhaseToStatus(execution.phase)} hasError={isError} />
                  )
                )}
                {autoApproved && (
                  <Tooltip content={t('message.tools.autoApproveEnabled')}>
                    <span
                      aria-label={t('message.tools.autoApproveEnabled')}
                      className="flex h-5 items-center text-success">
                      <ShieldCheck aria-hidden="true" size={13} strokeWidth={1.8} />
                    </span>
                  </Tooltip>
                )}
              </TitleActions>
            </TitleContent>
          </MessageTitleLabel>
        }
        actions={
          (isDone || isError) &&
          copyText && (
            <ActionButton
              className="message-action-button opacity-0 transition-opacity duration-150 group-hover/tool:visible group-hover/tool:opacity-100 focus-visible:visible focus-visible:opacity-100"
              onClick={() => void copyContent(id)}
              aria-label={t('common.copy')}>
              {copiedMap[id] ? t('common.copied') : t('common.copy')}
            </ActionButton>
          )
        }
        renderBody={() => (
          <ToolResponseContainer
            style={{
              fontFamily: messageFont === 'serif' ? 'var(--font-family-serif)' : 'var(--font-family)',
              fontSize
            }}>
            <ToolResponseContent
              isExpanded
              deferredOutput={deferredOutput}
              args={isStreaming ? partialArguments : input}
              isStreaming={isStreaming}
              responseText={responseText}
              response={isDone || isError ? rawOutput : undefined}
              skipMediaBlocks={hasAnyMedia}
              promotedMediaShown={showPromotedMedia}
              bodyMedia={showBodyMedia ? bodyMedia : undefined}
            />
          </ToolResponseContainer>
        )}
      />
      {detachedTaskRef && <DetachedMcpTaskRow initial={detachedTaskRef} />}
    </ToolContainer>
  )
}

type ExtractedContent = {
  text: string
  images: Array<{ src: string }>
  links: ToolResultLinkData[]
}

/**
 * Extract preview content from MCP tool response using SDK schema
 */
const extractPreviewContent = (
  response: unknown,
  options?: { readonly skipMediaBlocks?: boolean }
): ExtractedContent => {
  if (!response) return { text: '', images: [], links: [] }

  // Agent results may already have been unwrapped by the message adapter.
  const result = parseCallToolResult(response, { allowUnwrappedArray: true })
  if (result) {
    const contents = result.content
    if (contents.length === 0) return { text: '', images: [], links: [] }

    const textParts: string[] = []
    const images: Array<{ src: string }> = []
    const links: ToolResultLinkData[] = []
    for (const content of contents) {
      switch (content.type) {
        case 'text':
          if (content.text) {
            const textLinks = getToolResultLinks(content)
            if (textLinks) {
              for (const link of textLinks) links.push(link)
              break
            }
            try {
              const parsed = JSON.parse(content.text)
              textParts.push(JSON.stringify(parsed, null, 2))
            } catch {
              textParts.push(content.text)
            }
          }
          break
        case 'image':
          if (!options?.skipMediaBlocks && content.data) {
            images.push({ src: `data:${content.mimeType ?? 'image/png'};base64,${content.data}` })
          }
          break
        case 'resource':
          if (!options?.skipMediaBlocks) {
            textParts.push(`[Resource: ${content.resource?.uri ?? 'unknown'}]`)
          }
          break
        case 'resource_link': {
          if (options?.skipMediaBlocks) break
          if (content.mimeType?.startsWith('image/') && content.uri.startsWith('cherry-media://tool-result/')) {
            images.push({ src: content.uri })
            break
          }
          const resourceLinks = getToolResultLinks(content)
          if (resourceLinks) links.push(...resourceLinks)
          else textParts.push(content.uri)
          break
        }
      }
    }
    return { text: textParts.join('\n\n'), images, links }
  }

  // Fallback: return JSON string for unknown format
  const text = JSON.stringify(response, null, 2)
  const links = getToolResultLinks({ type: 'text', text: typeof response === 'string' ? response : text })
  return { text: links ? '' : text, images: [], links: links ?? [] }
}

const truncateArgText = (text: string): string => {
  const result = truncateOutput(text, MAX_ARG_VALUE_LENGTH)
  return result.isTruncated ? `${result.data}\n... truncated (${result.originalLength} chars)` : result.data
}

const formatArgPreviewValue = (value: unknown, depth = 0): string => {
  if (value === null) return 'null'
  if (value === undefined) return ''
  if (typeof value === 'string') return truncateArgText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value === 'bigint') return value.toString()

  if (depth >= 2) {
    if (Array.isArray(value)) return `[${value.length} items]`
    return '{...}'
  }

  if (Array.isArray(value)) {
    const visibleItems = value.slice(0, MAX_ARG_ARRAY_ITEMS).map((item) => formatArgPreviewValue(item, depth + 1))
    const suffix = value.length > MAX_ARG_ARRAY_ITEMS ? `, ... ${value.length - MAX_ARG_ARRAY_ITEMS} more items` : ''
    return `[${visibleItems.join(', ')}${suffix}]`
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    const visibleEntries = entries.slice(0, MAX_ARG_OBJECT_KEYS).map(([key, item]) => {
      return `${JSON.stringify(key)}: ${formatArgPreviewValue(item, depth + 1)}`
    })
    const suffix = entries.length > MAX_ARG_OBJECT_KEYS ? `, ... ${entries.length - MAX_ARG_OBJECT_KEYS} more keys` : ''
    return `{${visibleEntries.join(', ')}${suffix}}`
  }

  return truncateArgText(String(value))
}

const ToolResponseContent: FC<{
  isExpanded: boolean
  deferredOutput?: DeferredToolOutput
  args: unknown
  isStreaming: boolean
  response?: unknown
  responseText?: string
  skipMediaBlocks?: boolean
  promotedMediaShown?: boolean
  bodyMedia?: ExtractedMcpResultMedia
}> = ({
  isExpanded,
  args,
  isStreaming,
  responseText,
  response,
  deferredOutput,
  skipMediaBlocks,
  promotedMediaShown,
  bodyMedia
}) => {
  const [shouldRender, setShouldRender] = useState(false)

  useEffect(() => {
    if (!isExpanded) {
      setShouldRender(false)
      return
    }

    const timer = window.setTimeout(() => setShouldRender(true), TOOL_RESPONSE_RENDER_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [isExpanded])

  if (!isExpanded || !shouldRender) return null

  return (
    <>
      <ExpandedToolResponseContent
        args={args}
        isStreaming={isStreaming}
        responseText={responseText}
        response={responseText !== undefined || deferredOutput ? undefined : response}
        skipMediaBlocks={skipMediaBlocks}
        bodyMedia={bodyMedia}
      />
      {responseText === undefined && deferredOutput && (
        <>
          <DeferredMcpMedia resultRef={deferredOutput.$deferredToolResult} promotedMediaShown={promotedMediaShown} />
          <DeferredToolDetails resultRef={deferredOutput.$deferredToolResult} />
        </>
      )}
    </>
  )
}

function DeferredMcpMedia({
  resultRef,
  promotedMediaShown
}: {
  resultRef: DeferredToolResultRef
  promotedMediaShown?: boolean
}) {
  const { output, state } = useToolResult(resultRef, 'preview')
  const truncated = state.status === 'ready' && state.purpose === 'preview' && state.truncated
  const media = useMemo(() => extractMcpResultMedia(output, { truncated }), [output, truncated])
  const visibleMedia = useMemo(
    () => (promotedMediaShown ? filterRemainingMcpResultMedia(media) : media),
    [media, promotedMediaShown]
  )
  const { links } = useMemo(
    () => extractPreviewContent(output, { skipMediaBlocks: hasMcpResultMedia(media) }),
    [output, media]
  )
  return (
    <>
      {hasMcpResultMedia(visibleMedia) && <McpResultMediaPreview media={visibleMedia} />}
      {links.length > 0 && <ToolResultLinkList links={links} />}
    </>
  )
}

type RenderedResponse = { kind: 'highlighted'; content: string } | { kind: 'plain'; content: string }

const ExpandedToolResponseContent: FC<{
  args: unknown
  isStreaming: boolean
  response?: unknown
  responseText?: string
  skipMediaBlocks?: boolean
  bodyMedia?: ExtractedMcpResultMedia
}> = ({ args, isStreaming, responseText, response, skipMediaBlocks, bodyMedia }) => {
  const { t } = useTranslation()
  const { highlightCode } = useCodeStyle()
  const [showArgs, setShowArgs] = useState(false)
  const [showResponse, setShowResponse] = useState(false)
  const [renderedResponse, setRenderedResponse] = useState<RenderedResponse | null>(null)
  const [responseImages, setResponseImages] = useState<Array<{ src: string }>>([])
  const [responseLinks, setResponseLinks] = useState<ToolResultLinkData[]>([])
  const highlightedForRef = useRef<{ response: unknown; highlight: typeof highlightCode | null } | null>(null)

  useEffect(() => {
    const argsTimer = window.setTimeout(() => setShowArgs(true), TOOL_ARGS_RENDER_DELAY_MS)
    const responseTimer = window.setTimeout(() => setShowResponse(true), TOOL_RESPONSE_HIGHLIGHT_DELAY_MS)

    return () => {
      window.clearTimeout(argsTimer)
      window.clearTimeout(responseTimer)
    }
  }, [])

  // Parse args if it's a string (streaming partial JSON)
  const parsedArgs = useMemo(() => {
    if (!showArgs) return null
    if (!args) return null
    if (typeof args === 'string') {
      const parsed = parsePartialToolInput(args)
      return parsed !== undefined ? parsed : { arguments: truncateArgText(args) }
    }
    return args
  }, [args, showArgs])

  // Extract and highlight response when available
  useEffect(() => {
    if (!showResponse || !response) return
    // Reuse completed output on Activity re-show to avoid flashing and repeating the work.
    const last = highlightedForRef.current
    if (last && last.response === response && (last.highlight === null || last.highlight === highlightCode)) return

    let cancelled = false

    const highlight = async () => {
      setRenderedResponse(null)
      setResponseImages([])
      setResponseLinks([])
      const {
        text: previewContent,
        images,
        links
      } = extractPreviewContent(response, {
        skipMediaBlocks
      })
      if (cancelled) return
      setResponseImages(images)
      setResponseLinks(links)
      if (!previewContent) {
        highlightedForRef.current = { response, highlight: null }
        return
      }
      // Skip Shiki tokenization above the truncation threshold so large inline outputs stay readable and responsive.
      if (truncateOutput(previewContent).isTruncated) {
        highlightedForRef.current = { response, highlight: null }
        setRenderedResponse({ kind: 'plain', content: previewContent })
        return
      }
      const result = await highlightCode(previewContent, 'json')
      if (cancelled) return
      highlightedForRef.current = { response, highlight: highlightCode }
      setRenderedResponse(result ? { kind: 'highlighted', content: result } : null)
    }

    if (window.requestIdleCallback) {
      const idleId = window.requestIdleCallback(() => void highlight(), { timeout: 500 })
      return () => {
        cancelled = true
        window.cancelIdleCallback(idleId)
      }
    }

    const timer = window.setTimeout(() => void highlight(), 80)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [showResponse, response, highlightCode, skipMediaBlocks])

  // Handle both object and array args - for arrays, show as single entry
  const getEntries = (): Array<[string, unknown]> => {
    if (!parsedArgs || typeof parsedArgs !== 'object') return []
    if (Array.isArray(parsedArgs)) {
      return [['arguments', parsedArgs]]
    }
    return Object.entries(parsedArgs)
  }
  const entries = getEntries()

  const renderArgsTable = (): React.ReactNode => {
    if (entries.length === 0) return null
    return (
      <ArgsSection>
        <ArgsSectionTitle>{t('message.tools.sections.args')}</ArgsSectionTitle>
        <ArgsTable>
          <tbody>
            {entries.map(([key, value]) => (
              <tr key={key}>
                <ArgKey>{key}</ArgKey>
                <ArgValue>
                  <ToolText text={formatArgPreviewValue(value)} live={isStreaming} />
                </ArgValue>
              </tr>
            ))}
          </tbody>
        </ArgsTable>
      </ArgsSection>
    )
  }

  return (
    <div>
      {/* Arguments Table */}
      {renderArgsTable()}

      {/* Response */}
      {showResponse && responseText !== undefined && (
        <ResponseSection>
          <ArgsSectionTitle>{t('message.tools.sections.response')}</ArgsSectionTitle>
          <div className="text-xs leading-normal wrap-break-word whitespace-pre-wrap text-foreground">
            {responseText}
          </div>
        </ResponseSection>
      )}
      {response !== undefined &&
        response !== null &&
        (renderedResponse || responseImages.length > 0 || responseLinks.length > 0 || bodyMedia) && (
          <ResponseSection>
            <ArgsSectionTitle>{t('message.tools.sections.response')}</ArgsSectionTitle>
            {renderedResponse?.kind === 'highlighted' && (
              <MarkdownContainer className="markdown" dangerouslySetInnerHTML={{ __html: renderedResponse.content }} />
            )}
            {renderedResponse?.kind === 'plain' && (
              <pre className="m-0 font-(family-name:--code-font-family) text-xs leading-normal wrap-break-word whitespace-pre-wrap text-foreground">
                {renderedResponse.content}
              </pre>
            )}
            <ToolResultLinkList links={responseLinks} />
            {bodyMedia ? <McpResultMediaPreview media={bodyMedia} className="mt-1" /> : null}
            {responseImages.map((img, idx) => (
              <img
                key={idx}
                src={img.src}
                alt={t('message.tools.output_image_alt')}
                style={{ maxWidth: 300, borderRadius: 4, marginTop: 8 }}
              />
            ))}
          </ResponseSection>
        )}
    </div>
  )
}

const ToolContainer = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['group/tool my-px first:mt-0 first:pt-0', className].filter(Boolean).join(' ')} {...props} />
)

const MarkdownContainer = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={['[&_pre]:bg-transparent! [&_pre_span]:whitespace-pre-wrap', className].filter(Boolean).join(' ')}
    {...props}
  />
)

const MessageTitleLabel = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={['flex min-w-0 max-w-full flex-row items-center justify-between gap-2 overflow-hidden p-0', className]
      .filter(Boolean)
      .join(' ')}
    {...props}
  />
)

const TitleContent = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={['flex min-w-0 flex-1 flex-row items-center gap-1.5 overflow-hidden leading-5', className]
      .filter(Boolean)
      .join(' ')}
    {...props}
  />
)

const ToolName = ({ className, ...props }: ComponentPropsWithoutRef<typeof Flex>) => (
  <Flex
    className={[
      'min-w-0 max-w-full shrink overflow-hidden font-normal text-[13px] text-muted-foreground transition-colors duration-150 group-hover/tool:text-foreground',
      className
    ]
      .filter(Boolean)
      .join(' ')}
    {...props}
  />
)

const TitleActions = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['flex shrink-0 items-center gap-1.5', className].filter(Boolean).join(' ')} {...props} />
)

const ActionButton = ({ className, type = 'button', ...props }: ComponentPropsWithoutRef<'button'>) => (
  <button
    type={type}
    className={[
      'flex h-5 cursor-pointer items-center justify-center rounded border-none bg-transparent px-1 text-[11px] text-muted-foreground opacity-70 transition-[color,background-color,opacity] duration-200 hover:bg-accent hover:text-foreground hover:opacity-100 focus-visible:bg-accent focus-visible:text-foreground focus-visible:opacity-100',
      className
    ]
      .filter(Boolean)
      .join(' ')}
    {...props}
  />
)

const ToolResponseContainer = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={['relative max-h-[300px] overflow-auto rounded-none border-t-0', className].filter(Boolean).join(' ')}
    {...props}
  />
)

export default memo(MessageMcpTool)
