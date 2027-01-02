import { ContentBlockSchema } from '@modelcontextprotocol/core'
import { lazy, Suspense, useId } from 'react'
import { useTranslation } from 'react-i18next'

import type { GenericToolCall, ToolContentBlock } from '@cherrystudio/agent-runtime/tools'
import { Button, ScrollArea } from '@cherrystudio/ui'
import { sourceCode, StreamText } from '@renderer/components/StreamText'
import { getBuiltinToolLabelKey } from '@renderer/i18n/label'
import { PI_BUILTIN_TOOLS } from '@shared/ai/piBuiltinTools'
import { isKnownCherryMcpServer } from '@shared/ai/tools/cherryToolIdentity'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import { tryFileUrlToPath } from '@shared/utils/file'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import MessageImageBlock from '../../blocks/MessageImageBlock'
import ChatMarkdown from '../../markdown/ChatMarkdown'
import Link from '../../markdown/Link'
import { useOptionalMessageListActions } from '../../MessageListProvider'
import { AgentToolsType, type ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { ArgsSectionTitle, formatArgValue } from '../shared/ArgsTable'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { ToolText, useIsStreaming } from '../shared/GenericTools'
import {
  type ExtractedMcpResultMedia,
  extractMcpResultMedia,
  filterPromotedMcpResultMedia,
  filterRemainingMcpResultMedia,
  hasMcpResultMedia
} from '../shared/mcpResultMedia'
import { McpResultMediaPreview } from '../shared/McpResultMediaPreview'
import { AgentFileDiffView } from './AgentFileDiffView'
import { genericCategoryIcon } from './agentToolIcons'
import { LazyTerminalOutput } from './LazyTerminalOutput'
import { TerminalMetadataBadges } from './TerminalChrome'

const LazyToolAudioBlock = lazy(async () => {
  const module = await import('./ToolAudioBlock')
  return { default: module.ToolAudioBlock }
})

const PI_TOOL_CATEGORIES = new Map<string, GenericToolCall['category']>(
  PI_BUILTIN_TOOLS.map((tool) => [tool.name, tool.category])
)

type GenericToolProps = {
  tool: GenericToolCall
  output?: unknown
  outputTruncated?: boolean
  toolCallId?: string
}

const RAW_COMMAND_KEYS = ['CommandLine', 'command', 'cmd'] as const

// Claude Code projects these tools as generic calls whose titles are fixed English names.
const GENERIC_TOOL_LABEL_KEYS = new Map<string, string>([
  ['EnterPlanMode', 'message.tools.labels.enterPlanMode'],
  [AgentToolsType.EnterWorktree, 'message.tools.labels.enterWorktree'],
  [AgentToolsType.ExitWorktree, 'message.tools.labels.exitWorktree']
])

function extractCommand(args: unknown): { key: string; command: string } | undefined {
  if (!isPlainRecord(args)) return undefined
  for (const key of RAW_COMMAND_KEYS) {
    const command = nonEmptyString(args[key])
    if (command) return { key, command }
  }
  return undefined
}

const PRIMARY_PREVIEW_ARG_KEYS = [
  'path',
  'file_path',
  'DirectoryPath',
  'query',
  'url',
  'Url',
  'focus',
  'name',
  'title',
  'description',
  'prompt',
  'subject',
  'action'
] as const

const HEADER_PREVIEW_MAX_LENGTH = 60

function isEmptyDisplayValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  if (isPlainRecord(value)) return Object.keys(value).length === 0
  return false
}

function isSingleLineScalar(value: unknown): value is string | number | boolean | null {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return true
  return typeof value === 'string' && !/[\r\n]/.test(value)
}

function truncatePreview(value: string, maxLength = HEADER_PREVIEW_MAX_LENGTH): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxLength) return collapsed
  return `${collapsed.slice(0, maxLength - 1)}…`
}

function humanizeToolIdentifier(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return 'Tool'
  const words = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return 'Tool'
  return words
    .map((word, index) => {
      if (index === 0) return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
      return /^[A-Z0-9]{2,}$/.test(word) ? word : word.toLowerCase()
    })
    .join(' ')
}

function getHeaderTitle(tool: GenericToolCall): string {
  const title = tool.title.trim()
  const name = tool.name?.trim()
  if (title && title !== name) return title
  return humanizeToolIdentifier(title || name || 'Tool')
}

function extractHeaderPreview(tool: GenericToolCall, labelText: string): string | undefined {
  const normalizedLabel = labelText.toLowerCase()
  const firstLocation = tool.locations?.[0]?.path?.trim()
  if (firstLocation) {
    const baseName = firstLocation.split(/[/\\]/).filter(Boolean).pop() || firstLocation
    if (baseName && !normalizedLabel.includes(baseName.toLowerCase())) {
      return truncatePreview(baseName)
    }
  }
  if (!isPlainRecord(tool.args)) return undefined
  for (const key of PRIMARY_PREVIEW_ARG_KEYS) {
    const raw = nonEmptyString(tool.args[key])
    if (!raw) continue
    const firstLine = raw
      .split(/\r?\n/)
      .find((line) => line.trim())
      ?.trim()
    if (!firstLine) continue
    if (!normalizedLabel.includes(firstLine.toLowerCase())) {
      return truncatePreview(firstLine)
    }
  }
  return undefined
}

function unwrapTextContentArray(items: unknown[]): string | undefined {
  if (items.length === 0) return undefined
  const parts: string[] = []
  for (const item of items) {
    if (!isPlainRecord(item) || item.type !== 'text' || typeof item.text !== 'string') return undefined
    parts.push(item.text)
  }
  const joined = parts.join('\n')
  return joined.trim() ? joined : undefined
}

function normalizeDisplayOutput(output: unknown): unknown {
  if (Array.isArray(output)) {
    return unwrapTextContentArray(output) ?? output
  }
  if (
    isPlainRecord(output) &&
    Array.isArray(output.content) &&
    Object.keys(output).every((key) => key === 'content' || key === 'isError')
  ) {
    const text = unwrapTextContentArray(output.content)
    if (text !== undefined) return text
  }
  return output
}

function formatPrettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function KeyValueGrid({ entries }: { entries: Array<[string, string | number | boolean | null]> }) {
  if (entries.length === 0) return null
  return (
    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs leading-5">
      {entries.map(([key, value]) => (
        <div key={key} className="contents">
          <dt className="font-mono font-medium whitespace-nowrap text-muted-foreground">{key}</dt>
          <dd className="selectable min-w-0 font-mono break-all text-foreground">
            <ToolText text={formatArgValue(value)} />
          </dd>
        </div>
      ))}
    </dl>
  )
}

function StructuredValueSection({ title, value }: { title?: string; value: unknown }) {
  const normalized = normalizeDisplayOutput(value)
  if (isEmptyDisplayValue(normalized)) return null

  if (typeof normalized === 'string') {
    return (
      <div className="space-y-1.5">
        {title && <ArgsSectionTitle className="mb-0">{title}</ArgsSectionTitle>}
        <ScrollArea
          className="max-h-64 rounded-md border border-border-subtle bg-background-subtle"
          contentProps={{ className: 'p-2.5' }}>
          <pre className="selectable font-sans text-xs leading-5 break-words whitespace-pre-wrap text-foreground">
            <ToolText text={normalized} />
          </pre>
        </ScrollArea>
      </div>
    )
  }

  if (isPlainRecord(normalized)) {
    const entries = Object.entries(normalized).filter(([, fieldValue]) => !isEmptyDisplayValue(fieldValue))
    if (entries.length === 0) return null
    if (entries.every(([, fieldValue]) => isSingleLineScalar(fieldValue))) {
      return (
        <div className="space-y-1.5">
          {title && <ArgsSectionTitle className="mb-0">{title}</ArgsSectionTitle>}
          <KeyValueGrid entries={entries as Array<[string, string | number | boolean | null]>} />
        </div>
      )
    }
  }

  return (
    <div className="space-y-1.5">
      {title && <ArgsSectionTitle className="mb-0">{title}</ArgsSectionTitle>}
      <ScrollArea
        className="max-h-64 rounded-md border border-border-subtle bg-background-subtle font-mono text-xs"
        contentProps={{ className: 'p-2.5' }}>
        <pre className="selectable break-words whitespace-pre-wrap text-foreground">
          <ToolText text={formatPrettyJson(normalized)} />
        </pre>
      </ScrollArea>
    </div>
  )
}

const TRIVIAL_ACK_STRINGS = new Set(['ok', 'done', 'success', 'updated', 'delivered', 'stopped'])
const TRIVIAL_ACK_KEYS = new Set(['ok', 'success', 'delivered', 'updated', 'stopped', 'status'])

function isTrivialAckOutput(value: unknown): boolean {
  if (typeof value === 'string') {
    return TRIVIAL_ACK_STRINGS.has(value.trim().toLowerCase())
  }
  if (!isPlainRecord(value)) return false
  const entries = Object.entries(value)
  if (entries.length === 0 || entries.length > 2) return false
  return entries.every(([key, fieldValue]) => {
    if (!TRIVIAL_ACK_KEYS.has(key.toLowerCase())) return false
    if (fieldValue === true) return true
    return typeof fieldValue === 'string' && TRIVIAL_ACK_STRINGS.has(fieldValue.trim().toLowerCase())
  })
}

function isFullyPreviewedSingleArg(args: unknown, preview: string | undefined): boolean {
  if (!preview || !isPlainRecord(args)) return false
  const entries = Object.entries(args).filter(([, value]) => !isEmptyDisplayValue(value))
  if (entries.length !== 1) return false
  const [, rawValue] = entries[0]
  return typeof rawValue === 'string' && !/[\r\n]/.test(rawValue) && rawValue.trim() === preview
}

function getFilteredArgEntries(args: unknown, commandKey?: string): Array<[string, unknown]> {
  if (!isPlainRecord(args)) return []
  return Object.entries(args).filter(([key, value]) => key !== commandKey && !isEmptyDisplayValue(value))
}

function GenericOutputView({ output, title }: { output: unknown; title?: string }) {
  const { t } = useTranslation()
  return <StructuredValueSection title={title ?? t('message.tools.sections.output')} value={output} />
}

function GenericArgsView({ args, title }: { args: unknown; title: string }) {
  if (isEmptyDisplayValue(args)) return null
  if (!isPlainRecord(args)) {
    return <StructuredValueSection title={title} value={args} />
  }

  const entries = Object.entries(args).filter(([, value]) => !isEmptyDisplayValue(value))
  if (entries.length === 0) return null

  const scalarEntries = entries.filter((entry): entry is [string, string | number | boolean | null] =>
    isSingleLineScalar(entry[1])
  )
  const complexEntries = entries.filter((entry) => !isSingleLineScalar(entry[1]))

  return (
    <div className="space-y-2">
      <ArgsSectionTitle className="mb-0">{title}</ArgsSectionTitle>
      {scalarEntries.length > 0 && <KeyValueGrid entries={scalarEntries} />}
      {complexEntries.map(([key, value]) => (
        <div key={key} className="space-y-1">
          <div className="font-mono text-xs font-medium text-muted-foreground">{key}</div>
          <ScrollArea
            className="max-h-48 rounded-md border border-border-subtle bg-background-subtle font-mono text-xs"
            contentProps={{ className: 'p-2.5' }}>
            <pre className="selectable break-words whitespace-pre-wrap text-foreground">
              <ToolText text={typeof value === 'string' ? value : formatPrettyJson(value)} />
            </pre>
          </ScrollArea>
        </div>
      ))}
    </div>
  )
}

function ToolMarkdownBlock({ text }: { text: string }) {
  const id = useId()
  const live = useIsStreaming()
  return (
    <StreamText source={text} live={live} settings={sourceCode} markdown>
      {(shown, busy) => (
        <ChatMarkdown block={{ id, content: shown, status: busy ? 'streaming' : 'success' }} linkifyFilePaths />
      )}
    </StreamText>
  )
}

function ToolMediaBlock({ content }: { content: unknown }) {
  const { t } = useTranslation()
  const parsed = ContentBlockSchema.safeParse(content)
  if (!parsed.success) return <StructuredValueSection title={t('message.tools.sections.output')} value={content} />
  const block = parsed.data
  if (block.type === 'text') return <ToolMarkdownBlock text={block.text} />
  if (block.type === 'image') {
    return <MessageImageBlock sources={[{ url: `data:${block.mimeType};base64,${block.data}` }]} isSingle />
  }
  if (block.type === 'audio') {
    return (
      <Suspense fallback={null}>
        <LazyToolAudioBlock data={block.data} mimeType={block.mimeType} />
      </Suspense>
    )
  }
  if (block.type === 'resource_link' || block.type === 'resource') {
    const resource = block.type === 'resource' ? block.resource : block
    const name = block.type === 'resource_link' ? (block.title ?? block.name) : resource.uri
    const path = tryFileUrlToPath(resource.uri)
    return (
      <div className="space-y-2 text-sm">
        {path ? (
          <ClickableFilePath path={path} displayName={name} />
        ) : /^https?:\/\//i.test(resource.uri) ? (
          <Link href={resource.uri}>{name}</Link>
        ) : (
          <span className="break-all text-muted-foreground">{name}</span>
        )}
        {block.type === 'resource_link' && block.description && (
          <p className="text-xs text-muted-foreground">{block.description}</p>
        )}
        {'text' in resource && typeof resource.text === 'string' && (
          <ScrollArea className="max-h-64 rounded-md bg-muted" contentProps={{ className: 'p-2' }}>
            <pre className="text-xs break-all whitespace-pre-wrap">{resource.text}</pre>
          </ScrollArea>
        )}
        {'blob' in resource && typeof resource.blob === 'string' && (
          <a
            className="inline-block text-link hover:underline focus-visible:underline focus-visible:outline-hidden"
            download={path?.split(/[/\\]/).at(-1) ?? 'resource'}
            href={`data:application/octet-stream;base64,${resource.blob}`}>
            {t('common.download')}
          </a>
        )}
      </div>
    )
  }
  return <StructuredValueSection title={t('message.tools.sections.output')} value={content} />
}

export { genericCategoryIcon }

function GenericToolHeader({
  tool,
  labelText,
  preview
}: {
  tool: GenericToolCall
  labelText: string
  preview?: string
}) {
  const { t } = useTranslation()
  const parsed = parseFunctionCallToolName(tool.name)
  const isExternalMcp = Boolean(parsed && !isKnownCherryMcpServer(parsed.serverPart))
  const name = parsed && !isExternalMcp ? parsed.toolPart : tool.name?.replace(/^builtin_/, '')
  const labelKey = tool.name ? GENERIC_TOOL_LABEL_KEYS.get(tool.name) : undefined
  const builtinKey = !isExternalMcp && name ? getBuiltinToolLabelKey(name) : undefined
  const title = labelKey
    ? t(labelKey)
    : builtinKey && (tool.title === name || tool.title === tool.name)
      ? t(builtinKey, { defaultValue: labelText })
      : labelText
  const category = (name && PI_TOOL_CATEGORIES.get(name)) || tool.category
  const Icon = genericCategoryIcon(category)
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate font-normal text-muted-foreground">{title}</span>
      {preview && <span className="truncate font-normal text-muted-foreground">{preview}</span>}
    </span>
  )
}

export function presentGenericTool({
  tool,
  output,
  outputTruncated,
  toolCallId
}: GenericToolProps): ResolvedAgentToolPresentation {
  const command = extractCommand(tool.args)
  const effectiveOutput = output ?? tool.output
  const labelText = getHeaderTitle(tool)
  const preview = extractHeaderPreview(tool, labelText)

  const hasLocations = Boolean(tool.locations && tool.locations.length > 0)
  const filteredEntries = isPlainRecord(tool.args) ? getFilteredArgEntries(tool.args, command?.key) : undefined
  const filteredArgsRecord = filteredEntries?.length ? Object.fromEntries(filteredEntries) : undefined
  const hasArgs = filteredEntries ? filteredEntries.length > 0 : !isEmptyDisplayValue(tool.args)
  const blocks = tool.blocks ?? []
  const hasBlocks = blocks.length > 0
  const hasContentBlock = blocks.some((block) => block.type !== 'subagent_link')
  const media = !hasContentBlock ? extractMcpResultMedia(effectiveOutput, { truncated: outputTruncated }) : undefined
  const hasAnyMedia = media !== undefined && hasMcpResultMedia(media)
  const promotedMedia = media ? filterPromotedMcpResultMedia(media) : undefined
  const bodyMedia = media ? filterRemainingMcpResultMedia(media) : undefined
  const showPromotedMedia = promotedMedia !== undefined && hasMcpResultMedia(promotedMedia)
  const showBodyMedia = bodyMedia !== undefined && hasMcpResultMedia(bodyMedia)
  const displayOutput = hasAnyMedia ? media.contentText || undefined : effectiveOutput
  const normalizedOutput = normalizeDisplayOutput(displayOutput)
  const hasOutput = !hasContentBlock && !isEmptyDisplayValue(normalizedOutput)
  // Hide pure ack boilerplate when a single-arg status tool (e.g. update_focus) already fits verbatim in the header.
  const suppressRedundantStatusDetails =
    hasOutput &&
    isTrivialAckOutput(normalizedOutput) &&
    isFullyPreviewedSingleArg(filteredArgsRecord, preview) &&
    !command &&
    !hasLocations &&
    !hasBlocks &&
    !showBodyMedia
  const hasDetails = Boolean(
    !suppressRedundantStatusDetails && (command || hasLocations || hasArgs || hasBlocks || hasOutput || showBodyMedia)
  )

  return {
    key: `generic:${tool.name ?? labelText}`,
    header: <GenericToolHeader tool={tool} labelText={labelText} preview={preview} />,
    ...(showPromotedMedia ? { inlineContent: <McpResultMediaPreview media={promotedMedia} /> } : {}),
    renderBody: hasDetails
      ? () => (
          <GenericToolDetails
            tool={tool}
            output={displayOutput}
            command={command}
            toolCallId={toolCallId}
            bodyMedia={showBodyMedia ? bodyMedia : undefined}
          />
        )
      : undefined
  }
}

function getDeletedDiffPaths(blocks: readonly ToolContentBlock[]): ReadonlySet<string> {
  const byPath = Map.groupBy(
    blocks.filter((block) => block.type === 'diff'),
    (block) => block.path.trim()
  )
  const deleted = new Set<string>()
  for (const [path, group] of byPath) {
    if (group.every((block) => block.changeKind === 'deleted')) deleted.add(path)
  }
  return deleted
}

function GenericToolBlockView({
  block,
  deletedDiffPaths,
  toolCallId,
  toolName,
  headerTitle,
  openAgentToolFlow
}: {
  block: ToolContentBlock
  deletedDiffPaths: ReadonlySet<string>
  toolCallId?: string
  toolName?: string
  headerTitle: string
  openAgentToolFlow?: (input: { toolCallId: string; toolName?: string; title?: string }) => void
}) {
  const { t } = useTranslation()
  switch (block.type) {
    case 'markdown':
      return <ToolMarkdownBlock text={block.text} />
    case 'code':
      return (
        <ScrollArea
          className="max-h-60 rounded-md border border-border-subtle bg-background-subtle font-mono text-xs"
          contentProps={{ className: 'p-2.5' }}>
          <pre className="selectable break-words whitespace-pre-wrap text-foreground">{block.code}</pre>
        </ScrollArea>
      )
    case 'diff': {
      const interactive = !deletedDiffPaths.has(block.path.trim())
      const filePath = <ClickableFilePath path={block.path} interactive={interactive} />
      if (block.changeKind === 'unknown') return filePath
      return (
        <div className="space-y-1.5">
          {filePath}
          <AgentFileDiffView
            filePath={block.path}
            hunks={[
              {
                ...(block.oldText != null && { oldString: block.oldText }),
                newString: block.newText,
                ...(block.oldStartLine !== undefined && { oldStartLine: block.oldStartLine }),
                ...(block.newStartLine !== undefined && { newStartLine: block.newStartLine })
              }
            ]}
          />
        </div>
      )
    }
    case 'terminal':
      return (
        <div className="space-y-1">
          <LazyTerminalOutput content={block.output ?? block.terminalId} maxHeight="16rem" />
          <TerminalMetadataBadges signal={block.signal} truncated={block.truncated} />
        </div>
      )
    case 'subagent_link':
      return toolCallId && openAgentToolFlow ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            openAgentToolFlow({
              toolCallId,
              toolName,
              title: headerTitle
            })
          }>
          {block.title ?? t('agent.session.openSubagent', 'Open Subagent')}
        </Button>
      ) : null
    case 'media': {
      const value = block.block
      if (isPlainRecord(value) && value.type === 'text') {
        const text = nonEmptyString(value.text)
        if (text) return <StructuredValueSection title={t('message.tools.sections.output')} value={text} />
      }
      return <ToolMediaBlock content={value} />
    }
  }
}

function GenericToolDetails({
  tool,
  output,
  command,
  toolCallId,
  bodyMedia
}: GenericToolProps & { command?: { key: string; command: string }; bodyMedia?: ExtractedMcpResultMedia }) {
  const { t } = useTranslation()
  const messageListActions = useOptionalMessageListActions('tool')

  const argsEntries = getFilteredArgEntries(tool.args, command?.key)
  const filteredArgs =
    argsEntries.length > 0 ? Object.fromEntries(argsEntries) : isPlainRecord(tool.args) ? undefined : tool.args

  const blocks = tool.blocks ?? []
  const diffBlockPaths = new Set(blocks.filter((block) => block.type === 'diff').map((block) => block.path.trim()))
  const deletedDiffPaths = getDeletedDiffPaths(blocks)
  const visibleLocations = tool.locations?.filter((loc) => loc.line != null || !diffBlockPaths.has(loc.path.trim()))
  const hasBlocks = blocks.length > 0
  const hasContentBlock = blocks.some((block) => block.type !== 'subagent_link')
  const showRawOutput = !hasContentBlock && !isEmptyDisplayValue(normalizeDisplayOutput(output))

  return (
    <div className="space-y-3 text-xs">
      {command && (
        <div>
          <ArgsSectionTitle className="mb-1.5">{t('message.tools.sections.command')}</ArgsSectionTitle>
          <LazyTerminalOutput content={command.command} commandMode />
        </div>
      )}
      {visibleLocations && visibleLocations.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {visibleLocations.map((loc, idx) => (
            <ClickableFilePath
              key={`${loc.path}:${loc.line ?? ''}:${idx}`}
              path={loc.path}
              line={loc.line}
              interactive={!deletedDiffPaths.has(loc.path.trim())}
            />
          ))}
        </div>
      )}
      {filteredArgs !== undefined && <GenericArgsView args={filteredArgs} title={t('message.tools.sections.input')} />}
      {hasBlocks && (
        <div className="space-y-2">
          {blocks.map((block, index) => (
            <GenericToolBlockView
              key={`${block.type}:${index}`}
              block={block}
              deletedDiffPaths={deletedDiffPaths}
              toolCallId={toolCallId}
              toolName={tool.name ?? tool.title}
              headerTitle={getHeaderTitle(tool)}
              openAgentToolFlow={messageListActions?.openAgentToolFlow}
            />
          ))}
        </div>
      )}
      {showRawOutput && <GenericOutputView output={output} />}
      {bodyMedia ? <McpResultMediaPreview media={bodyMedia} className="mt-0" /> : null}
    </div>
  )
}
