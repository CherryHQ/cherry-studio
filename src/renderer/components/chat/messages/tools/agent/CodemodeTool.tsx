import { Check } from 'lucide-react'
import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import CopyIcon from '@renderer/components/icons/CopyIcon'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import { useOptionalMessageListActions } from '../../MessageListProvider'
import type { ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { useIsStreaming } from '../shared/GenericTools'
import {
  type ExtractedMcpResultMedia,
  extractMcpResultMedia,
  filterPromotedMcpResultMedia,
  filterRemainingMcpResultMedia,
  hasMcpResultMedia
} from '../shared/mcpResultMedia'
import { McpResultMediaPreview } from '../shared/McpResultMediaPreview'
import ToolHeader from '../ToolHeader'

const CodeViewer = lazy(() => import('@renderer/components/CodeViewer'))

interface CodemodeExecOutput {
  result?: unknown
  logs?: string[]
  error?: string
  isError?: boolean
}

function parseCodemodeOutput(output: unknown, media: ExtractedMcpResultMedia): CodemodeExecOutput {
  if (typeof output === 'string') return { result: output }
  if (!isPlainRecord(output)) {
    if (media.contentText !== undefined) {
      return media.contentText ? { result: media.contentText } : {}
    }
    return output === undefined || output === null ? {} : { result: output }
  }

  const hasExecFields = 'result' in output || 'logs' in output || 'error' in output || 'isError' in output
  if (!hasExecFields) {
    if (media.contentText !== undefined) {
      return media.contentText ? { result: media.contentText } : {}
    }
    return { result: output }
  }

  const logs = Array.isArray(output.logs)
    ? output.logs.filter((entry): entry is string => typeof entry === 'string')
    : undefined

  return {
    ...(output.result !== undefined && { result: output.result }),
    ...(logs && { logs }),
    ...(typeof output.error === 'string' && { error: output.error }),
    ...(typeof output.isError === 'boolean' && { isError: output.isError })
  }
}

function stringifyResponse(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function CodemodeBody({
  code,
  logs,
  logCount,
  error,
  result,
  bodyMedia
}: {
  code: string
  logs?: string
  logCount: number
  error?: string
  result?: string
  bodyMedia?: ExtractedMcpResultMedia
}) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
  const [copied, setCopied] = useTemporaryValue(false)
  const isStreaming = useIsStreaming()

  const copyCode = () => {
    if (!code || !actions?.copyText) return
    Promise.resolve(actions.copyText(code, { successMessage: t('message.copied') }))
      .then(() => setCopied(true))
      .catch(() => actions.notifyError?.(t('message.copy.failed')))
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {code ? (
        <div className="min-w-0">
          <div className="mb-1 flex min-h-7 items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('message.tools.sections.code')}</span>
            {actions?.copyText ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={copied ? t('common.copied') : t('common.copy')}
                onClick={copyCode}>
                {copied ? <Check size={14} className="text-primary" /> : <CopyIcon size={14} />}
              </Button>
            ) : null}
          </div>
          <Suspense
            fallback={
              <ScrollArea
                className="max-h-72 rounded-md bg-background-subtle font-mono text-xs"
                contentProps={{ className: 'p-2' }}>
                <pre className="selectable break-words whitespace-pre-wrap text-foreground">{code}</pre>
              </ScrollArea>
            }>
            <CodeViewer
              value={code}
              language="javascript"
              expanded={false}
              maxHeight="18rem"
              wrapped={false}
              autoScrollToBottom={isStreaming}
              options={{ highlight: !isStreaming }}
            />
          </Suspense>
        </div>
      ) : null}

      {logs ? (
        <div className="min-w-0">
          <div className="mb-1 text-xs font-medium text-muted-foreground">
            {t('message.tools.sections.logs', { count: logCount })}
          </div>
          <ScrollArea
            className="max-h-72 rounded-md bg-background-subtle font-mono text-xs"
            contentProps={{ className: 'p-2' }}>
            <pre className="selectable break-words whitespace-pre-wrap text-foreground">{logs}</pre>
          </ScrollArea>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-md border border-error-border bg-error-subtle p-2 text-xs whitespace-pre-wrap text-error-subtle-foreground">
          {error}
        </div>
      ) : null}

      {result !== undefined ? (
        <div className="min-w-0">
          <div className="mb-1 text-xs font-medium text-muted-foreground">{t('message.tools.sections.output')}</div>
          <ScrollArea
            className="max-h-72 rounded-md bg-background-subtle font-mono text-xs"
            contentProps={{ className: 'p-2' }}>
            <pre className="selectable break-words whitespace-pre-wrap text-foreground">{result}</pre>
          </ScrollArea>
        </div>
      ) : null}

      {bodyMedia ? <McpResultMediaPreview media={bodyMedia} className="mt-0" /> : null}
    </div>
  )
}

export function CodemodeTool({
  input,
  output,
  hasError,
  outputTruncated
}: {
  input?: unknown
  output?: unknown
  hasError?: boolean
  outputTruncated?: boolean
}): ResolvedAgentToolPresentation {
  const args = isPlainRecord(input) ? input : undefined
  const code = typeof args?.code === 'string' ? args.code : ''
  const description = nonEmptyString(args?.description)
  const media = extractMcpResultMedia(output, { hasError, truncated: outputTruncated })
  const promotedMedia = filterPromotedMcpResultMedia(media)
  const bodyMedia = filterRemainingMcpResultMedia(media)
  const parsed = parseCodemodeOutput(output, media)
  const logs = parsed.logs?.length ? parsed.logs.join('\n') : undefined
  const result = parsed.isError ? undefined : parsed.result !== undefined ? stringifyResponse(parsed.result) : undefined
  const showPromotedMedia = hasMcpResultMedia(promotedMedia)
  const showBodyMedia = hasMcpResultMedia(bodyMedia)
  const hasDetails = Boolean(code || logs || parsed.error || result !== undefined || showBodyMedia)

  return {
    key: 'codemode',
    header: (
      <ToolHeader toolName="codemode" args={input} params={description} variant="collapse-label" showStatus={false} />
    ),
    ...(showPromotedMedia ? { inlineContent: <McpResultMediaPreview media={promotedMedia} /> } : {}),
    renderBody: hasDetails
      ? () => (
          <CodemodeBody
            code={code}
            logs={logs}
            logCount={parsed.logs?.length ?? 0}
            error={parsed.error}
            result={result}
            bodyMedia={showBodyMedia ? bodyMedia : undefined}
          />
        )
      : undefined,
    bodyClassName: 'max-h-[32rem] px-3 py-2'
  }
}
