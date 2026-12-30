import { Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { webSearchInputSchema, type WebSearchOutputItem, webSearchOutputSchema } from '@shared/ai/builtinTools'

import { ToolRowFrame } from '../frame/ToolRowFrame'
import { DEFAULT_TOOL_TEXT_BUDGET } from '../model/textBudget'
import { getToolCallRawOutput, isToolCallActive, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { DeferredToolDetails } from '../shared/DeferredToolDetails'
import { TruncatedIndicator } from '../shared/GenericTools'
import { WebProviderMark } from '../shared/ProviderMark'
import { extractToolErrorText } from '../toolError'
import { useToolCallPreview } from '../useToolCallPreview'
import { SourceLink } from '../webSearch/SourceLink'
import { sourceUrl } from './sourceUrl'

const MAX_LOOSE_WEB_SEARCH_ITEMS = 50

interface NormalizedWebSearchItem {
  id: string | number
  url: string
  title: string
  snippet?: string
}

interface ExtractedWebSearchDisplay {
  items: readonly NormalizedWebSearchItem[] | null
  fallbackText?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Display target emitted by provider-executed Responses web search tools. */
function getProviderWebSearchTarget(response: unknown): string {
  if (!isRecord(response) || !isRecord(response.action)) return ''

  const action = response.action
  switch (action.type) {
    case 'search':
      return typeof action.query === 'string' ? action.query : ''
    case 'openPage':
      return typeof action.url === 'string' ? action.url : ''
    case 'findInPage':
      if (typeof action.pattern === 'string' && action.pattern) return action.pattern
      return typeof action.url === 'string' ? action.url : ''
    default:
      return ''
  }
}

function getWebSearchQuery(view: ToolCallView, rawOutput: unknown): string {
  if (view.canonical?.kind === 'web_search' && view.canonical.query) {
    return view.canonical.query
  }
  const inputParse = webSearchInputSchema.safeParse(view.input)
  if (inputParse.success) return inputParse.data.query
  if (isRecord(view.input) && typeof view.input.query === 'string' && view.input.query.trim()) {
    return view.input.query.trim()
  }
  if (isRecord(rawOutput) && typeof rawOutput.query === 'string' && rawOutput.query.trim()) {
    return rawOutput.query.trim()
  }
  return getProviderWebSearchTarget(rawOutput)
}

function extractLooseWebSearchItems(candidate: unknown): readonly NormalizedWebSearchItem[] | null {
  const list = Array.isArray(candidate)
    ? candidate
    : isRecord(candidate) && Array.isArray(candidate.results)
      ? candidate.results
      : null
  if (!list) return null

  const items: NormalizedWebSearchItem[] = []
  for (let idx = 0; idx < list.length && items.length < MAX_LOOSE_WEB_SEARCH_ITEMS; idx += 1) {
    const entry = list[idx]
    if (!isRecord(entry) || typeof entry.url !== 'string' || !entry.url.trim()) continue
    const url = entry.url.trim()
    const rawId = typeof entry.id === 'string' || typeof entry.id === 'number' ? entry.id : `${url}#${idx}`
    const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : url
    const snippet = entry.snippet ?? entry.content
    items.push({ id: rawId, url, title, snippet: typeof snippet === 'string' ? snippet : undefined })
  }
  return items.length > 0 ? items : null
}

function serializeFallbackWebSearchOutput(rawOutput: unknown): string | undefined {
  if (rawOutput === undefined || rawOutput === null) return undefined
  if (typeof rawOutput === 'string') {
    const trimmed = rawOutput.trim()
    return trimmed || undefined
  }
  try {
    const serialized = JSON.stringify(rawOutput, null, 2)
    if (!serialized || serialized === '{}' || serialized === '[]') return undefined
    return serialized
  } catch {
    return undefined
  }
}

function extractWebSearchDisplay(view: ToolCallView, rawOutput: unknown): ExtractedWebSearchDisplay {
  const outputParse = webSearchOutputSchema.safeParse(rawOutput)
  if (outputParse.success) {
    return {
      items: outputParse.data.map((item: WebSearchOutputItem) => ({
        id: item.id,
        url: item.url,
        title: item.title || item.url,
        snippet: item.content
      }))
    }
  }

  const looseItems = extractLooseWebSearchItems(rawOutput)
  if (looseItems) {
    return { items: looseItems }
  }

  if (view.execution.phase === 'done') {
    const inlineText = view.execution.output.storage === 'inline' ? view.execution.output.text?.trim() : undefined
    const fallbackText =
      inlineText ||
      (view.canonical?.kind === 'web_search' || view.identity.wireName === 'WebSearch'
        ? serializeFallbackWebSearchOutput(rawOutput)
        : undefined)
    if (fallbackText) {
      return { items: null, fallbackText }
    }
  }

  return { items: null }
}

const MessageWebSearchToolLabel = ({
  view,
  rawOutput,
  display
}: {
  view: ToolCallView
  rawOutput: unknown
  display: ExtractedWebSearchDisplay
}) => {
  const { t } = useTranslation()
  const query = getWebSearchQuery(view, rawOutput)
  // An unparseable output means the search came from a foreign provider formula (e.g. Kimi encrypted payload);
  // keep `fetch_opaque` instead of claiming zero results.
  const resultText =
    display.items === null
      ? t('message.websearch.fetch_opaque')
      : display.items.length === 0
        ? t('message.websearch.fetch_empty')
        : t('message.websearch.fetch_complete', { count: display.items.length })

  const error = isToolCallError(view)
  const status = error ? t('message.tools.error') : isToolCallActive(view) ? t('message.searching') : resultText
  return (
    <span className="flex min-w-0 items-center gap-1.5 py-0.5 text-[13px] leading-5 text-muted-foreground">
      <WebProviderMark output={rawOutput} fallback={<Search size={14} aria-hidden className="shrink-0" />} />
      {query && <span className="min-w-0 truncate">{sourceUrl(query)?.label ?? query}</span>}
      <span className={error ? 'text-destructive' : 'shrink-0 text-foreground-tertiary'}>{status}</span>
    </span>
  )
}

export const MessageWebSearchToolTitle = ({ view: originalView }: { view: ToolCallView }) => {
  const { view, deferredOutput } = useToolCallPreview(originalView)
  const rawOutput = getToolCallRawOutput(view)
  const display = extractWebSearchDisplay(view, rawOutput)
  // Group only identical targets for display. Citation ids stay in the original result.
  if (display.items) {
    const seen = new Set<string>()
    display.items = display.items.filter(({ url }) => {
      if (seen.has(url)) return false
      seen.add(url)
      return true
    })
  }
  const hasResults =
    view.execution.phase === 'done' &&
    ((display.items === null && Boolean(deferredOutput)) ||
      (display.items?.length ?? 0) > 0 ||
      Boolean(display.fallbackText))
  // Only the normalized error envelope carries the failure text; a foreign opaque payload must keep its own label.
  const failureText =
    view.execution.phase === 'error' && isRecord(rawOutput) && rawOutput.isError === true
      ? extractToolErrorText(rawOutput)
      : undefined
  const label = <MessageWebSearchToolLabel view={view} rawOutput={rawOutput} display={display} />

  if (!hasResults && !failureText) return label

  return (
    <div className="group/tool my-px first:mt-0 first:pt-0">
      <ToolRowFrame
        phase={view.execution.phase}
        variant="light"
        chevron="always"
        disclosureKey={`search:${view.id}`}
        className="message-tools-container border-none"
        contentTestId={`collapse-content-${view.id}`}
        header={label}
        renderBody={() =>
          deferredOutput && display.items === null ? (
            <DeferredToolDetails resultRef={deferredOutput.$deferredToolResult} fallbackText={display.fallbackText} />
          ) : hasResults ? (
            <MessageWebSearchToolBody display={display} />
          ) : (
            <pre className="m-0 font-mono text-xs break-words whitespace-pre-wrap text-foreground">{failureText}</pre>
          )
        }
      />
    </div>
  )
}

export const MessageWebSearchToolBody = ({ display }: { display: ExtractedWebSearchDisplay }) => {
  if (!display.items || display.items.length === 0) {
    if (!display.fallbackText) return null
    return <WebSearchText text={display.fallbackText} />
  }

  return (
    <ul className="flex flex-col gap-0.5 p-0 text-[13px] leading-5 [&>li]:m-0 [&>li]:p-0">
      {display.items.map((result, index) => {
        const source = sourceUrl(result.url)
        const title = result.title === result.url ? source?.label : result.title
        const content = (
          <>
            <span className="flex min-w-0 items-baseline gap-2">
              <span aria-hidden className="text-xs text-muted-foreground tabular-nums">
                {index + 1}
              </span>
              <span className="min-w-0 flex-1 truncate">{title || result.url.split(/[?#]/)[0].replace(/.*@/, '')}</span>
              {source && <span className="max-w-[40%] truncate text-muted-foreground">{source.domain}</span>}
            </span>
            {result.snippet && result.snippet !== title && (
              <span className="line-clamp-2 pl-4 text-xs text-muted-foreground">{result.snippet.slice(0, 280)}</span>
            )}
          </>
        )
        return (
          <li key={result.url}>
            {source ? (
              <SourceLink href={source.href} className="block rounded-md px-2 py-1 no-underline hover:bg-accent">
                {content}
              </SourceLink>
            ) : (
              <div className="px-2 py-1">{content}</div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function WebSearchText({ text }: { text: string }) {
  const { t } = useTranslation()
  const [offsets, setOffsets] = useState([0])
  useEffect(() => setOffsets([0]), [text])
  const offset = offsets.at(-1) ?? 0
  let end = Math.min(offset + DEFAULT_TOOL_TEXT_BUDGET, text.length)
  // Keep a surrogate pair together when it straddles the page boundary.
  if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1
  const truncated = end < text.length
  return (
    <div>
      <pre className="m-0 text-[13px] leading-5 break-words whitespace-pre-wrap text-foreground">
        {text.slice(offset, end)}
      </pre>
      {truncated && <TruncatedIndicator originalLength={new TextEncoder().encode(text).byteLength} />}
      <div className="flex items-center gap-2">
        {offset > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setOffsets((current) => current.slice(0, -1))}>
            {t('common.previous')}
          </Button>
        )}
        {truncated && (
          <Button size="sm" variant="ghost" onClick={() => setOffsets((current) => [...current, end])}>
            {t('common.next')}
          </Button>
        )}
      </div>
    </div>
  )
}
