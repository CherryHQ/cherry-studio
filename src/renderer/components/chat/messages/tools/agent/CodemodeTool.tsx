import { Check } from 'lucide-react'
import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import CopyIcon from '@renderer/components/icons/CopyIcon'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { tryFileUrlToPath } from '@shared/utils/file'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import ImageBlock from '../../blocks/ImageBlock'
import Link from '../../markdown/Link'
import { useOptionalMessageListActions } from '../../MessageListProvider'
import type { ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { useIsStreaming } from '../shared/GenericTools'
import { ToolResultLinkList } from '../shared/ToolResultLinkList'
import { getToolResultLinks, type ToolResultLinkData } from '../shared/toolResultLinks'
import ToolHeader from '../ToolHeader'
import { type CodemodeExtractedMedia, extractCodemodeMedia, hasCodemodeMedia } from './codemodeMedia'

const CodeViewer = lazy(() => import('@renderer/components/CodeViewer'))
const LazyToolAudioBlock = lazy(async () => {
  const module = await import('./ToolAudioBlock')
  return { default: module.ToolAudioBlock }
})
const LazyMessageVideo = lazy(() => import('../../frame/MessageVideo'))

interface CodemodeExecOutput {
  result?: unknown
  logs?: string[]
  error?: string
  isError?: boolean
}

function parseCodemodeOutput(output: unknown, media: CodemodeExtractedMedia): CodemodeExecOutput {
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

function CodemodeInlineMedia({ media }: { media: CodemodeExtractedMedia }) {
  const { t } = useTranslation()

  const httpLinks: ToolResultLinkData[] = []
  const otherLinks: CodemodeExtractedMedia['resourceLinks'][number][] = []
  for (const link of media.resourceLinks) {
    const resolved = getToolResultLinks({
      type: 'resource_link',
      uri: link.uri,
      name: link.name,
      ...(link.title ? { title: link.title } : {}),
      ...(link.mimeType ? { mimeType: link.mimeType } : {})
    })
    if (resolved?.length) {
      httpLinks.push(...resolved)
    } else {
      otherLinks.push(link)
    }
  }

  return (
    <div className="mt-1.5 flex min-w-0 flex-col gap-2">
      {media.images.length > 0 ? <ImageBlock images={media.images} isSingle={media.images.length === 1} /> : null}

      {media.videos.map((video, index) => (
        <div key={`${index}:${video.url ?? video.filePath ?? ''}`} className="min-w-0">
          <Suspense fallback={null}>
            <LazyMessageVideo url={video.url} filePath={video.filePath} />
          </Suspense>
        </div>
      ))}

      {media.audios.map((audio, index) => (
        <div key={`${index}:${audio.mimeType}`} className="min-w-0">
          <Suspense fallback={null}>
            <LazyToolAudioBlock data={audio.data} mimeType={audio.mimeType} />
          </Suspense>
        </div>
      ))}

      {httpLinks.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1">
          <ToolResultLinkList links={httpLinks} />
        </div>
      ) : null}

      {otherLinks.map((link, index) => {
        const label = link.title ?? link.name
        const filePath = tryFileUrlToPath(link.uri)
        return (
          <div key={`${index}:${link.uri}`} className="flex min-w-0 flex-col gap-0.5 text-sm">
            {filePath ? (
              <ClickableFilePath path={filePath} displayName={label} />
            ) : (
              <span className="break-all text-muted-foreground">{label}</span>
            )}
            {link.description ? <p className="text-xs text-muted-foreground">{link.description}</p> : null}
          </div>
        )
      })}

      {media.resources.map((resource, index) => {
        const filePath = tryFileUrlToPath(resource.uri)
        const label = resource.filename ?? resource.uri
        return (
          <div
            key={`${index}:${resource.uri}`}
            className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border-subtle bg-background-subtle/50 p-2 text-sm">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {filePath ? (
                  <ClickableFilePath path={filePath} displayName={label} />
                ) : /^https?:\/\//i.test(resource.uri) ? (
                  <Link href={resource.uri}>{label}</Link>
                ) : (
                  <span className="truncate font-mono text-xs text-foreground">{label}</span>
                )}
                {resource.mimeType ? <span className="text-xs text-muted-foreground">{resource.mimeType}</span> : null}
              </div>
              {resource.blob !== undefined ? (
                <a
                  className="shrink-0 text-xs text-link hover:underline focus-visible:underline focus-visible:outline-hidden"
                  download={resource.filename ?? 'resource'}
                  href={`data:application/octet-stream;base64,${resource.blob}`}>
                  {t('common.download')}
                </a>
              ) : null}
            </div>
            {resource.text !== undefined ? (
              <ScrollArea
                className="max-h-48 rounded-md bg-background-subtle font-mono text-xs"
                contentProps={{ className: 'p-2' }}>
                <pre className="selectable break-words whitespace-pre-wrap text-foreground">{resource.text}</pre>
              </ScrollArea>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function CodemodeBody({
  code,
  logs,
  logCount,
  error,
  result
}: {
  code: string
  logs?: string
  logCount: number
  error?: string
  result?: string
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
    </div>
  )
}

export function CodemodeTool({
  input,
  output,
  hasError
}: {
  input?: unknown
  output?: unknown
  hasError?: boolean
}): ResolvedAgentToolPresentation {
  const args = isPlainRecord(input) ? input : undefined
  const code = typeof args?.code === 'string' ? args.code : ''
  const description = nonEmptyString(args?.description)
  const media = extractCodemodeMedia(output, { hasError })
  const parsed = parseCodemodeOutput(output, media)
  const logs = parsed.logs?.length ? parsed.logs.join('\n') : undefined
  const result = parsed.isError ? undefined : parsed.result !== undefined ? stringifyResponse(parsed.result) : undefined
  const hasDetails = Boolean(code || logs || parsed.error || result !== undefined)
  const showInlineMedia = hasCodemodeMedia(media)

  return {
    key: 'codemode',
    header: (
      <ToolHeader toolName="codemode" args={input} params={description} variant="collapse-label" showStatus={false} />
    ),
    ...(showInlineMedia ? { inlineContent: <CodemodeInlineMedia media={media} /> } : {}),
    renderBody: hasDetails
      ? () => (
          <CodemodeBody
            code={code}
            logs={logs}
            logCount={parsed.logs?.length ?? 0}
            error={parsed.error}
            result={result}
          />
        )
      : undefined,
    bodyClassName: 'max-h-[32rem] px-3 py-2'
  }
}
