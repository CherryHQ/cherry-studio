import { useTranslation } from 'react-i18next'

import { Spinner } from '@cherrystudio/ui'
import {
  KB_SEARCH_NO_MATCHES_PREFIX,
  kbSearchInputSchema,
  type KbSearchOutputItem,
  kbSearchOutputSchema
} from '@shared/ai/builtinTools'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import { ToolRowFrame } from '../frame/ToolRowFrame'
import { parseCallToolResult } from '../model/normalizeToolOutput'
import { getToolCallRawOutput, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { useToolCallPreview } from '../useToolCallPreview'

type ParsedKnowledgeSearchOutput =
  | { kind: 'results'; items: KbSearchOutputItem[] }
  | { kind: 'error'; message: string }
  | { kind: 'text'; message: string }
  | { kind: 'no-matches' }
  | { kind: 'empty' }

function classifyKnowledgeText(text: string): ParsedKnowledgeSearchOutput {
  const trimmed = text.trim()
  if (!trimmed) return { kind: 'empty' }
  try {
    const parsedJson: unknown = JSON.parse(trimmed)
    const arrayParse = kbSearchOutputSchema.safeParse(parsedJson)
    if (arrayParse.success) return { kind: 'results', items: arrayParse.data }
    const parsedError = isPlainRecord(parsedJson) ? nonEmptyString(parsedJson.error) : undefined
    if (parsedError) {
      return { kind: 'error', message: parsedError }
    }
  } catch {
    // Plain-text note returned by knowledgeSearchModelOutput.
  }
  if (/^knowledge base search failed/i.test(trimmed)) {
    return { kind: 'error', message: trimmed }
  }
  const normalized = trimmed.toLowerCase()
  const noMatchesPrefix = KB_SEARCH_NO_MATCHES_PREFIX.toLowerCase()
  if (normalized === noMatchesPrefix || normalized.startsWith(`${noMatchesPrefix} `)) {
    return { kind: 'no-matches' }
  }
  return { kind: 'text', message: trimmed }
}

function parseKnowledgeSearchOutput(raw: unknown): ParsedKnowledgeSearchOutput {
  const directArray = kbSearchOutputSchema.safeParse(raw)
  if (directArray.success) return { kind: 'results', items: directArray.data }

  const rawError = isPlainRecord(raw) ? nonEmptyString(raw.error) : undefined
  if (rawError) {
    return { kind: 'error', message: rawError }
  }

  const mcpResult = parseCallToolResult(raw, { allowUnwrappedArray: true })
  if (mcpResult) {
    const joinedText = mcpResult.content
      .filter((item): item is { type: 'text'; text: string } => item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n')
      .trim()
    if (mcpResult.isError) {
      return joinedText ? { kind: 'error', message: joinedText } : { kind: 'error', message: '' }
    }
    return classifyKnowledgeText(joinedText)
  }

  if (typeof raw === 'string') {
    return classifyKnowledgeText(raw)
  }

  return { kind: 'empty' }
}

function MessageKnowledgeSearchToolLabel({
  view,
  parsed
}: {
  view: ToolCallView
  parsed: ParsedKnowledgeSearchOutput
}) {
  const { t } = useTranslation()
  const inputParse = kbSearchInputSchema.safeParse(view.input)
  const query = inputParse.success ? inputParse.data.query : ''
  const resultCount = parsed.kind === 'results' ? parsed.items.length : 0

  if (isToolCallError(view) || parsed.kind === 'error') {
    return (
      <span className="flex min-w-0 flex-1 items-center justify-between gap-3 py-0.5 text-[13px] text-muted-foreground leading-5">
        <span className="min-w-0 truncate">{query}</span>
        <span className="shrink-0 text-danger">{t('message.tools.error')}</span>
      </span>
    )
  }

  if (view.turnEnded && view.execution.phase !== 'done') {
    return (
      <span className="flex min-w-0 flex-1 items-center justify-between gap-3 py-0.5 text-[13px] text-muted-foreground leading-5">
        <span className="min-w-0 truncate">{query}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{t('local_agents.tool_result_unknown')}</span>
      </span>
    )
  }

  return view.execution.phase !== 'done' ? (
    <Spinner
      text={
        <span className="flex min-w-0 items-center gap-1 py-0.5 text-[13px] leading-5">
          {t('message.searching')}
          <span className="min-w-0 truncate">{query}</span>
        </span>
      }
    />
  ) : (
    <span className="flex items-center gap-1.5 py-0.5 text-[13px] leading-5 text-muted-foreground transition-colors duration-150 group-hover/tool:text-foreground">
      {t('message.websearch.fetch_complete', { count: resultCount })}
    </span>
  )
}

export function MessageKnowledgeSearchToolTitle({ view: originalView }: { view: ToolCallView }) {
  const { view } = useToolCallPreview(originalView)
  const parsed = parseKnowledgeSearchOutput(getToolCallRawOutput(view))
  const isDone = view.execution.phase === 'done'
  const isFailed = isToolCallError(view) || parsed.kind === 'error'
  const hasDetailMessage =
    (isDone || isFailed) &&
    ((parsed.kind === 'error' && parsed.message.length > 0) || parsed.kind === 'text' || parsed.kind === 'no-matches')
  const hasResults = isDone && parsed.kind === 'results' && parsed.items.length > 0
  const label = <MessageKnowledgeSearchToolLabel view={view} parsed={parsed} />

  if (!hasResults && !hasDetailMessage) return label

  return (
    <div className="group/tool my-px first:mt-0 first:pt-0">
      <ToolRowFrame
        phase={isFailed ? 'error' : view.execution.phase}
        variant="light"
        chevron="none"
        className="message-tools-container border-none"
        contentTestId={`collapse-content-${view.id}`}
        header={label}
        renderBody={() => <MessageKnowledgeSearchToolBody view={view} />}
      />
    </div>
  )
}

export function MessageKnowledgeSearchToolBody({ view }: { view: ToolCallView }) {
  const { t } = useTranslation()
  const parsed = parseKnowledgeSearchOutput(getToolCallRawOutput(view))
  const isFailed = isToolCallError(view) || parsed.kind === 'error'
  if (view.execution.phase !== 'done' && !isFailed) return null

  if (parsed.kind === 'error' || parsed.kind === 'text' || parsed.kind === 'no-matches') {
    const message = parsed.kind === 'no-matches' ? t('message.knowledge.no_matches') : parsed.message
    if (!message) return null
    return (
      <p
        className={
          parsed.kind === 'error'
            ? 'm-0 whitespace-pre-wrap break-words text-[13px] leading-5 text-danger'
            : 'm-0 whitespace-pre-wrap break-words text-[13px] leading-5 text-muted-foreground'
        }>
        {message}
      </p>
    )
  }

  if (parsed.kind !== 'results') return null

  return (
    <ul className="flex flex-col gap-1 p-0 text-[13px] leading-5 [&>li]:m-0 [&>li]:min-w-0 [&>li]:p-0">
      {parsed.items.map((result: KbSearchOutputItem) => (
        <li key={result.id} className="flex min-w-0 gap-2">
          <span className="shrink-0 text-foreground-tertiary">{result.id}</span>
          <span className="min-w-0 truncate">{result.content}</span>
        </li>
      ))}
    </ul>
  )
}
