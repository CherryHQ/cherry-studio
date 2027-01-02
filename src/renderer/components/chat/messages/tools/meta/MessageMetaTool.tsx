import type { ComponentPropsWithoutRef, FC } from 'react'
import { memo, use, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import { useTimer } from '@renderer/hooks/useTimer'
import { ipcApi } from '@renderer/ipc'

import { CompactLivePreviewContext } from '../../hooks/useMessageDisclosureState'
import { useOptionalMessageListActions } from '../../MessageListProvider'
import { ToolRowFrame } from '../frame/ToolRowFrame'
import { getToolCallRawOutput, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { ArgKey, ArgsSection, ArgsSectionTitle, ArgsTable, ArgValue, formatArgValue } from '../shared/ArgsTable'
import { toolPhaseToStatus, ToolStatusIndicator } from '../shared/GenericTools'
import {
  type ExtractedMcpResultMedia,
  extractMcpResultMedia,
  filterPromotedMcpResultMedia,
  filterRemainingMcpResultMedia,
  hasMcpResultMedia,
  shouldPreviewDeferredToolMedia
} from '../shared/mcpResultMedia'
import { McpResultMediaPreview } from '../shared/McpResultMediaPreview'
import { extractProjectedToolMediaRef, useToolCallPreview } from '../useToolCallPreview'
import { isMetaToolName, type MetaToolName } from './metaToolNames'

export { isMetaToolName, META_TOOL_NAMES, type MetaToolName } from './metaToolNames'

interface Props {
  view: ToolCallView
}

const MessageMetaTool: FC<Props> = ({ view: originalView }) => {
  const {
    view: preview,
    deferredOutput,
    previewTruncated
  } = useToolCallPreview(originalView, shouldPreviewDeferredToolMedia(originalView))
  const { id, execution } = preview
  const previewOutput = getToolCallRawOutput(preview)
  const compactPreview = use(CompactLivePreviewContext)
  const [copied, setCopied] = useState(false)
  const { setTimeoutTimer } = useTimer()
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
  const copyText = actions?.copyText
  const notifyError = actions?.notifyError

  const isStreaming = execution.phase === 'streaming-input'
  const isInFlight = isStreaming || execution.phase === 'running' || execution.phase === 'awaiting-approval'
  const isDone = execution.phase === 'done'
  const isError = execution.phase === 'error'
  const hasError = isToolCallError(preview)
  const media = useMemo(
    () => extractMcpResultMedia(previewOutput, { hasError, truncated: previewTruncated }),
    [previewOutput, hasError, previewTruncated]
  )
  const promotedMedia = useMemo(() => filterPromotedMcpResultMedia(media), [media])
  const bodyMedia = useMemo(() => filterRemainingMcpResultMedia(media), [media])
  const showPromotedMedia = !compactPreview && hasMcpResultMedia(promotedMedia)
  const showBodyMedia = hasMcpResultMedia(bodyMedia)

  const resolvedMetaToolName = resolveMetaToolName(originalView)
  const titleLabel = useTitleLabel(originalView, resolvedMetaToolName)

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!copyText) return
    try {
      let response = getToolCallRawOutput(originalView)
      const fullRef = deferredOutput?.$deferredToolResult ?? extractProjectedToolMediaRef(response)
      if (fullRef) {
        const result = await ipcApi.request('ai.tool.get_result', {
          ...fullRef,
          purpose: 'full'
        })
        if (result.status !== 'ready' || result.purpose !== 'full') throw new Error(result.status)
        response = result.output
      }
      await copyText(JSON.stringify({ args: originalView.input, response }, null, 2), {
        successMessage: t('message.copied')
      })
      setCopied(true)
      setTimeoutTimer('copyMetaTool', () => setCopied(false), 2000)
    } catch {
      notifyError?.(t('message.copy.failed'))
    }
  }

  return (
    <Container>
      <ToolRowFrame
        phase={execution.phase}
        variant="light"
        chevron="none"
        disclosureKey={`meta-tool:${id}`}
        defaultExpanded={!compactPreview && isInFlight}
        preview={showPromotedMedia ? <McpResultMediaPreview media={promotedMedia} /> : undefined}
        contentTestId={`collapse-content-${id}`}
        className="message-tools-container border-none [--status-color-error:var(--muted-foreground)] [--status-color-invoking:var(--primary)] [--status-color-success:var(--primary)] [--status-color-warning:var(--warning)]"
        header={
          <MessageTitleLabel>
            <TitleContent>
              <ToolName>{titleLabel}</ToolName>
            </TitleContent>
            <TitleActions>
              <ToolStatusIndicator status={toolPhaseToStatus(execution.phase)} hasError={hasError} />
            </TitleActions>
          </MessageTitleLabel>
        }
        actions={
          (isDone || isError) &&
          copyText && (
            <CopyButton
              className="message-action-button invisible opacity-0 transition-opacity duration-150 group-hover/tool:visible group-hover/tool:opacity-100 focus-visible:visible focus-visible:opacity-100"
              onClick={handleCopy}
              aria-label={t('common.copy')}>
              {copied ? t('common.copied') : t('common.copy')}
            </CopyButton>
          )
        }
        renderBody={() => (
          <Body
            view={preview}
            rawOutput={previewOutput}
            toolName={resolvedMetaToolName}
            bodyMedia={showBodyMedia ? bodyMedia : undefined}
          />
        )}
      />
    </Container>
  )
}

function resolveMetaToolName(view: ToolCallView): MetaToolName {
  if (isMetaToolName(view.identity.displayName)) return view.identity.displayName
  if (view.canonical?.kind === 'custom' && view.canonical.customType === 'pi:codemode') return 'codemode'
  return view.identity.displayName as MetaToolName
}

function useTitleLabel(view: ToolCallView, name: MetaToolName): string {
  const argRecord = isRecord(view.input) ? view.input : undefined

  switch (name) {
    case 'tool_search': {
      const q = typeof argRecord?.query === 'string' ? argRecord.query : undefined
      const ns = typeof argRecord?.namespace === 'string' ? argRecord.namespace : undefined
      const parts = [q && `"${q}"`, ns && `ns=${ns}`].filter(Boolean)
      return `tool_search${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`
    }
    case 'tool_inspect': {
      const targetName = typeof argRecord?.name === 'string' ? argRecord.name : '?'
      return `tool_inspect · ${targetName}`
    }
    case 'tool_invoke': {
      const targetName = typeof argRecord?.name === 'string' ? argRecord.name : '?'
      return `tool_invoke · ${targetName}`
    }
    case 'tool_exec':
    case 'codemode': {
      const desc = typeof argRecord?.description === 'string' ? argRecord.description.trim() : ''
      return desc ? `${name} · ${desc}` : name
    }
  }
}

// ── Body dispatcher ────────────────────────────────────────────────

const Body: FC<{
  view: ToolCallView
  rawOutput: unknown
  toolName: MetaToolName
  bodyMedia?: ExtractedMcpResultMedia
}> = ({ view, rawOutput, toolName, bodyMedia }) => {
  switch (toolName) {
    case 'tool_search':
      return <ToolSearchBody view={view} rawOutput={rawOutput} />
    case 'tool_inspect':
      return <ToolInspectBody view={view} rawOutput={rawOutput} />
    case 'tool_invoke':
      return <ToolInvokeBody view={view} rawOutput={rawOutput} bodyMedia={bodyMedia} />
    case 'tool_exec':
    case 'codemode':
      return <ToolExecBody view={view} rawOutput={rawOutput} bodyMedia={bodyMedia} />
  }
}

// ── tool_search ────────────────────────────────────────────────────

interface SearchOutput {
  loaded?: string[]
  matchedNamespaces?: Array<{
    namespace: string
    tools: Array<{ name: string; description?: string; inputSchema?: unknown }>
  }>
}

/**
 * The model gets full descriptions + (optional) schemas in its tool result;
 * the UI only needs the names — descriptions are noisy for humans browsing
 * a multi-namespace match. Group by namespace, list names as chips.
 */
const ToolSearchBody: FC<{ view: ToolCallView; rawOutput: unknown }> = ({ view, rawOutput }) => {
  const { t } = useTranslation()
  const args = isRecord(view.input) ? view.input : undefined
  const out = isRecord(rawOutput) ? (rawOutput as SearchOutput) : undefined
  const matchedNamespaces =
    out?.matchedNamespaces ??
    (out?.loaded?.length ? [{ namespace: 'pi', tools: out.loaded.map((name) => ({ name })) }] : [])

  return (
    <BodyContainer>
      <ArgsBlock args={args} />
      {view.execution.phase === 'done' && matchedNamespaces.length === 0 && (
        <Empty>{t('message.tools.meta.no_tools_matched')}</Empty>
      )}
      {matchedNamespaces.map((group) => (
        <NamespaceGroup key={group.namespace}>
          <NamespaceTitle>
            <code>{group.namespace}</code> <small>({group.tools.length})</small>
          </NamespaceTitle>
          <ToolNameList>
            {group.tools.map((tool) => (
              <ToolNameChip key={tool.name}>{tool.name}</ToolNameChip>
            ))}
          </ToolNameList>
        </NamespaceGroup>
      ))}
    </BodyContainer>
  )
}

// ── tool_inspect ───────────────────────────────────────────────────

const ToolInspectBody: FC<{ view: ToolCallView; rawOutput: unknown }> = ({ view, rawOutput }) => {
  const { t } = useTranslation()
  const args = isRecord(view.input) ? view.input : undefined
  const jsDoc = typeof rawOutput === 'string' ? rawOutput : undefined
  return (
    <BodyContainer>
      <ArgsBlock args={args} />
      {jsDoc && (
        <ResponseBlock title={t('message.tools.sections.jsdoc')}>
          <CodeBlock>{jsDoc}</CodeBlock>
        </ResponseBlock>
      )}
    </BodyContainer>
  )
}

// ── tool_invoke ────────────────────────────────────────────────────

/**
 * `tool_invoke` wraps an inner tool call (`{ name, arguments }` or `{ name, params }`). The outer card
 * header already names the inner tool (`tool_invoke · <name>`), so the body
 * shows the call's input + output flat — not a second nested collapsible card,
 * which duplicated the name/status and buried the params an extra expand deep.
 */
const ToolInvokeBody: FC<{ view: ToolCallView; rawOutput: unknown; bodyMedia?: ExtractedMcpResultMedia }> = ({
  view,
  rawOutput,
  bodyMedia
}) => {
  const { t } = useTranslation()
  const args = isRecord(view.input) ? view.input : undefined
  const innerName = typeof args?.name === 'string' ? args.name : undefined
  const rawInnerParams = args?.arguments !== undefined ? args.arguments : args?.params
  const innerParams = isRecord(rawInnerParams) ? rawInnerParams : undefined
  const media = extractMcpResultMedia(rawOutput, { hasError: isToolCallError(view) })
  const displayOutput = hasMcpResultMedia(media) ? media.contentText || undefined : rawOutput

  if (!innerName) {
    return (
      <BodyContainer>
        <Empty>{t('message.tools.meta.invoke_missing_name')}</Empty>
      </BodyContainer>
    )
  }

  return (
    <BodyContainer>
      <ArgsBlock args={innerParams} />
      {displayOutput !== undefined && displayOutput !== null && (
        <ResponseBlock title={t('message.tools.sections.output')}>
          <CodeBlock>{stringifyResponse(displayOutput)}</CodeBlock>
        </ResponseBlock>
      )}
      {bodyMedia ? <McpResultMediaPreview media={bodyMedia} className="mt-0" /> : null}
    </BodyContainer>
  )
}

// ── tool_exec ──────────────────────────────────────────────────────

interface ExecOutput {
  result?: unknown
  logs?: string[]
  error?: string
  isError?: boolean
}

const ToolExecBody: FC<{ view: ToolCallView; rawOutput: unknown; bodyMedia?: ExtractedMcpResultMedia }> = ({
  view,
  rawOutput,
  bodyMedia
}) => {
  const { t } = useTranslation()
  const args = isRecord(view.input) ? view.input : undefined
  const code = typeof args?.code === 'string' ? args.code : ''
  const media = extractMcpResultMedia(rawOutput, { hasError: isToolCallError(view) })
  const normalizedOutput = hasMcpResultMedia(media) ? media.contentText || undefined : rawOutput
  const out: ExecOutput | undefined =
    typeof normalizedOutput === 'string'
      ? { result: normalizedOutput }
      : isRecord(normalizedOutput)
        ? normalizedOutput
        : undefined

  const { highlightCode } = useCodeStyle()
  const [highlighted, setHighlighted] = useState<string>('')

  // Tracks the inputs of the last completed highlight so an <Activity> re-show
  // (which re-runs this effect with unchanged inputs) skips the shiki pass.
  const highlightedForRef = useRef<{ code: string; highlight: typeof highlightCode } | null>(null)
  useEffect(() => {
    if (!code) return
    const last = highlightedForRef.current
    if (last && last.code === code && last.highlight === highlightCode) return
    let cancelled = false
    void highlightCode(code, 'javascript').then((html) => {
      if (cancelled) return
      highlightedForRef.current = { code, highlight: highlightCode }
      setHighlighted(html)
    })
    return () => {
      cancelled = true
    }
  }, [code, highlightCode])

  return (
    <BodyContainer>
      <ResponseBlock title={t('message.tools.sections.code')}>
        {highlighted ? (
          <Highlighted className="markdown" dangerouslySetInnerHTML={{ __html: highlighted }} />
        ) : (
          <CodeBlock>{code}</CodeBlock>
        )}
      </ResponseBlock>
      {out?.logs && out.logs.length > 0 && (
        <ResponseBlock title={t('message.tools.sections.logs', { count: out.logs.length })}>
          <CodeBlock>{out.logs.join('\n')}</CodeBlock>
        </ResponseBlock>
      )}
      {out?.error && (
        <ResponseBlock title={t('message.tools.status.error')}>
          <CodeBlock data-error>{out.error}</CodeBlock>
        </ResponseBlock>
      )}
      {!out?.isError && out?.result !== undefined && (
        <ResponseBlock title={t('message.tools.sections.output')}>
          <CodeBlock>{stringifyResponse(out.result)}</CodeBlock>
        </ResponseBlock>
      )}
      {bodyMedia ? <McpResultMediaPreview media={bodyMedia} className="mt-0" /> : null}
    </BodyContainer>
  )
}

// ── Shared render helpers ──────────────────────────────────────────

const ArgsBlock: FC<{ args?: Record<string, unknown> }> = ({ args }) => {
  const { t } = useTranslation()
  const entries = useMemo(() => (args ? Object.entries(args) : []), [args])
  if (entries.length === 0) return null
  return (
    <ArgsSection>
      <ArgsSectionTitle>{t('message.tools.sections.args')}</ArgsSectionTitle>
      <ArgsTable>
        <tbody>
          {entries.map(([k, v]) => (
            <tr key={k}>
              <ArgKey>{k}</ArgKey>
              <ArgValue>{formatArgValue(v)}</ArgValue>
            </tr>
          ))}
        </tbody>
      </ArgsTable>
    </ArgsSection>
  )
}

const ResponseBlock: FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <ResponseSectionStyled>
    <ArgsSectionTitle>{title}</ArgsSectionTitle>
    {children}
  </ResponseSectionStyled>
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringifyResponse(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

const Container = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['group/tool my-px first:mt-0 first:pt-0', className].filter(Boolean).join(' ')} {...props} />
)

const MessageTitleLabel = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={['flex w-full flex-row items-center justify-between gap-2 p-0', className].filter(Boolean).join(' ')}
    {...props}
  />
)

const TitleContent = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={['flex min-w-0 flex-1 flex-row items-center gap-1.5 leading-5', className].filter(Boolean).join(' ')}
    {...props}
  />
)

const ToolName = ({ className, ...props }: ComponentPropsWithoutRef<'span'>) => (
  <span
    className={[
      'min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-normal text-[13px] text-muted-foreground transition-colors duration-150 group-hover/tool:text-foreground',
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

const CopyButton = ({ className, type = 'button', ...props }: ComponentPropsWithoutRef<'button'>) => (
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

const BodyContainer = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['flex flex-col gap-2.5', className].filter(Boolean).join(' ')} {...props} />
)

const NamespaceGroup = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['flex flex-col gap-1.5', className].filter(Boolean).join(' ')} {...props} />
)

const ToolNameList = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['flex flex-wrap gap-1', className].filter(Boolean).join(' ')} {...props} />
)

const ToolNameChip = ({ className, ...props }: ComponentPropsWithoutRef<'code'>) => (
  <code
    className={[
      'font-(family-name:--code-font-family) inline-flex items-center rounded border border-border bg-muted px-1.5 py-0.5 text-foreground text-xs',
      className
    ]
      .filter(Boolean)
      .join(' ')}
    {...props}
  />
)

const NamespaceTitle = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={['text-muted-foreground text-xs [&_small]:opacity-70', className].filter(Boolean).join(' ')}
    {...props}
  />
)

const ResponseSectionStyled = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['flex flex-col gap-1', className].filter(Boolean).join(' ')} {...props} />
)

const CodeBlock = ({ className, ...props }: ComponentPropsWithoutRef<'pre'>) => (
  <pre
    className={[
      'wrap-break-word font-(family-name:--code-font-family) m-0 max-h-[300px] overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs data-[error=true]:text-(--status-color-error)',
      className
    ]
      .filter(Boolean)
      .join(' ')}
    {...props}
  />
)

const Highlighted = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={[
      '[&_pre]:max-h-[300px] [&_pre]:overflow-auto [&_pre]:rounded [&_pre]:bg-muted! [&_pre]:p-2 [&_pre]:text-xs',
      className
    ]
      .filter(Boolean)
      .join(' ')}
    {...props}
  />
)

const Empty = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['text-foreground-tertiary text-xs italic', className].filter(Boolean).join(' ')} {...props} />
)

export default memo(MessageMetaTool)
