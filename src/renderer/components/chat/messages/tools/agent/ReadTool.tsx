import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'

import { getLanguageByFilePath } from '@renderer/utils/codeLanguage'
import { formatFileSize } from '@renderer/utils/file'
import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import type {
  ReadToolInput as ReadToolInputType,
  ReadToolOutput as ReadToolOutputType,
  ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { SkeletonValue, TruncatedIndicator } from '../shared/GenericTools'
import { truncateOutput } from '../shared/truncateOutput'
import { extractToolErrorText } from '../toolError'
import ToolHeader from '../ToolHeader'

const LazyCodeViewer = lazy(() => import('@renderer/components/CodeViewer'))

const removeSystemReminderTags = (text: string): string => {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
}

/**
 * Strip line number prefixes from Read tool output.
 * The model returns lines like: "     1→content" or "    10→content"
 * Pattern: optional spaces + digits + arrow (→) + actual content
 */
const stripLineNumbers = (text: string): string => {
  return text.replace(/^ *\d+→/gm, '')
}

const READ_IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const getReadImages = (output: unknown): Array<{ data: string; mimeType: string }> => {
  const items = Array.isArray(output) ? output : [output]
  return items.flatMap((item) => {
    if (!isRecord(item) || item.type !== 'image') return []
    const source = isRecord(item.source) && item.source.type === 'base64' ? item.source : undefined
    const file = isRecord(item.file) ? item.file : undefined
    const data = source?.data ?? file?.base64
    const mimeType = source?.media_type ?? file?.type
    if (typeof data !== 'string' || !data || typeof mimeType !== 'string' || !READ_IMAGE_MIME_TYPES.has(mimeType))
      return []
    return [{ data, mimeType }]
  })
}

const extractReadText = (item: unknown): string | null => {
  if (!isRecord(item)) return null
  if (item.type === 'text' && typeof item.text === 'string') {
    return removeSystemReminderTags(item.text)
  }
  if (item.type === 'content' && isRecord(item.content)) {
    const inner = item.content
    if (inner.type === 'text' && typeof inner.text === 'string') {
      return removeSystemReminderTags(inner.text)
    }
  }
  return null
}

const normalizeOutputString = (output?: ReadToolOutputType): string | null => {
  if (!output) return null

  const content = typeof output === 'object' && 'content' in output ? output.content : output

  if (Array.isArray(content)) {
    const parts = content.map(extractReadText).filter((part): part is string => part !== null)
    return parts.length > 0 ? parts.join('') : null
  }

  if (typeof output === 'object' && 'file' in output) {
    const file = output.file
    if (typeof file === 'object' && file !== null && 'content' in file && typeof file.content === 'string') {
      return removeSystemReminderTags(file.content)
    }
  }

  if (typeof output !== 'string') return null

  return removeSystemReminderTags(output)
}

const getOutputStats = (outputString: string | null) => {
  if (!outputString) return null

  return {
    lineCount: outputString.split('\n').length,
    fileSize: new Blob([outputString]).size
  }
}

function formatReadLineRange(offset?: number, limit?: number): string | undefined {
  const hasOffset = typeof offset === 'number' && Number.isFinite(offset) && offset > 0
  const hasLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0
  if (hasOffset && hasLimit) return `L${offset}-${offset + limit - 1}`
  if (hasOffset) return `L${offset}+`
  if (hasLimit) return `L1-${limit}`
  return undefined
}

function ReadToolHeader({ input }: { input?: ReadToolInputType }) {
  return (
    <ToolHeader
      toolName={AgentToolsType.Read}
      args={input}
      hideDescription={Boolean(input?.file_path)}
      params={!input?.file_path ? <SkeletonValue value={undefined} width="120px" /> : undefined}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function ReadToolTrailing({
  input,
  output,
  hasError
}: {
  input?: ReadToolInputType
  output?: ReadToolOutputType
  hasError?: boolean
}) {
  const { t } = useTranslation()
  const errorText = hasError ? extractToolErrorText(output) : undefined
  const outputString = errorText ? null : normalizeOutputString(output)
  const stats = getOutputStats(outputString)
  const lineRange = formatReadLineRange(input?.offset, input?.limit)
  const statsLabel = stats
    ? `${t('message.tools.units.line', { count: stats.lineCount })}, ${formatFileSize(stats.fileSize)}`
    : undefined

  if (!lineRange && !statsLabel) return null

  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
      {lineRange && <span className="shrink-0 font-mono text-xs text-muted-foreground">{lineRange}</span>}
      {statsLabel && <span className="shrink-0 font-normal text-[13px] text-muted-foreground">{statsLabel}</span>}
    </span>
  )
}

function ReadToolBody({
  input,
  output,
  hasError
}: {
  input?: ReadToolInputType
  output?: ReadToolOutputType
  hasError?: boolean
}) {
  const { t } = useTranslation()
  const errorText = hasError ? extractToolErrorText(output) : undefined
  const outputString = errorText ?? normalizeOutputString(output)
  const images = hasError ? [] : getReadImages(output)
  const language = getLanguageByFilePath(input?.file_path ?? '')
  const { data: truncatedOutput, isTruncated, originalLength } = truncateOutput(outputString)
  const strippedOutput = truncatedOutput ? (errorText ? truncatedOutput : stripLineNumbers(truncatedOutput)) : null

  if (!strippedOutput && images.length === 0) {
    return <SkeletonValue value={null} width="100%" fallback={null} />
  }

  return (
    <div className="space-y-2">
      {strippedOutput && (
        <div>
          <Suspense fallback={null}>
            <LazyCodeViewer
              value={strippedOutput}
              language={errorText ? 'text' : language}
              expanded={false}
              wrapped={false}
              maxHeight={240}
              options={{ lineNumbers: true }}
            />
          </Suspense>
          {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
        </div>
      )}
      {images.map((image, index) => (
        <img
          key={index}
          src={`data:${image.mimeType};base64,${image.data}`}
          alt={t('message.tools.sections.output')}
          className="max-w-[300px] rounded"
        />
      ))}
    </div>
  )
}

export function ReadTool({
  input,
  output,
  hasError
}: {
  input?: ReadToolInputType
  output?: ReadToolOutputType
  hasError?: boolean
}): ResolvedAgentToolPresentation {
  const filename = input?.file_path ? getFilePreviewFileName(input.file_path) : undefined
  const line = typeof input?.offset === 'number' && input.offset > 0 ? input.offset : undefined
  const hasErrorText = hasError ? Boolean(extractToolErrorText(output)) : false
  const hasBody = hasErrorText || Boolean(normalizeOutputString(output)) || getReadImages(output).length > 0

  return {
    key: AgentToolsType.Read,
    header: <ReadToolHeader input={input} />,
    headerLink: input?.file_path ? (
      <ClickableFilePath path={input.file_path} displayName={filename} line={line} />
    ) : undefined,
    headerTrailing: <ReadToolTrailing input={input} output={output} hasError={hasError} />,
    renderBody: hasBody ? () => <ReadToolBody input={input} output={output} hasError={hasError} /> : undefined
  }
}
