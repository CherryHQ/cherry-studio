import { useTranslation } from 'react-i18next'

import { Spinner } from '@cherrystudio/ui'
import Link from '@renderer/components/chat/messages/markdown/Link'
import Favicon from '@renderer/components/icons/FallbackFavicon'
import { webSearchInputSchema, type WebSearchOutputItem, webSearchOutputSchema } from '@shared/ai/builtinTools'

import { ToolRowFrame } from '../frame/ToolRowFrame'
import { getToolCallRawOutput, isToolCallActive, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { useToolCallPreview } from '../useToolCallPreview'

/** Split a result URL into the favicon hostname (keeps `www.`) and the display domain (drops it). */
function parseResultUrl(url: string): { hostname: string; domain: string } {
  try {
    const hostname = new URL(url).hostname
    return { hostname, domain: hostname.replace(/^www\./, '') }
  } catch {
    return { hostname: '', domain: url }
  }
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
  return getProviderWebSearchTarget(rawOutput)
}

const MessageWebSearchToolLabel = ({ view }: { view: ToolCallView }) => {
  const { t } = useTranslation()
  const rawOutput = getToolCallRawOutput(view)
  const outputParse = webSearchOutputSchema.safeParse(rawOutput)
  const query = getWebSearchQuery(view, rawOutput)
  // An unparseable output means the search came from a foreign provider formula (e.g. Kimi encrypted payload);
  // keep `fetch_opaque` instead of claiming zero results.
  const resultText = !outputParse.success
    ? t('message.websearch.fetch_opaque')
    : outputParse.data.length === 0
      ? t('message.websearch.fetch_empty')
      : t('message.websearch.fetch_complete', { count: outputParse.data.length })

  if (isToolCallError(view)) {
    return (
      <span className="flex min-w-0 flex-1 items-center justify-between gap-3 py-0.5 text-[13px] text-muted-foreground leading-5">
        <span className="min-w-0 truncate">{query}</span>
        <span className="shrink-0 text-danger">{t('message.tools.error')}</span>
      </span>
    )
  }

  if (isToolCallActive(view)) {
    return (
      <Spinner
        text={
          <span className="flex min-w-0 items-center gap-1 py-0.5 text-[13px] leading-5">
            {t('message.searching')}
            <span className="min-w-0 truncate">{query}</span>
          </span>
        }
      />
    )
  }

  return (
    <span className="flex min-w-0 flex-1 items-center justify-between gap-3 py-0.5 text-[13px] text-muted-foreground leading-5 transition-colors duration-150 group-hover/tool:text-foreground">
      <span className="min-w-0 truncate">{query || resultText}</span>
      {query && <span className="shrink-0 text-foreground-tertiary">{resultText}</span>}
    </span>
  )
}

export const MessageWebSearchToolTitle = ({ view: originalView }: { view: ToolCallView }) => {
  const { view } = useToolCallPreview(originalView)
  const rawOutput = getToolCallRawOutput(view)
  const outputParse = webSearchOutputSchema.safeParse(rawOutput)
  const canonicalText =
    view.execution.phase === 'done' &&
    !outputParse.success &&
    view.canonical?.kind === 'web_search' &&
    view.execution.output.storage === 'inline'
      ? view.execution.output.text?.trim()
      : undefined
  const hasResults =
    view.execution.phase === 'done' && ((outputParse.success && outputParse.data.length > 0) || Boolean(canonicalText))
  const label = <MessageWebSearchToolLabel view={view} />

  if (!hasResults) return label

  return (
    <div className="group/tool my-px first:mt-0 first:pt-0">
      <ToolRowFrame
        phase={view.execution.phase}
        variant="light"
        chevron="none"
        className="message-tools-container border-none"
        contentTestId={`collapse-content-${view.id}`}
        header={label}
        renderBody={() => <MessageWebSearchToolBody view={view} />}
      />
    </div>
  )
}

export const MessageWebSearchToolBody = ({ view }: { view: ToolCallView }) => {
  if (view.execution.phase !== 'done') return null
  const rawOutput = getToolCallRawOutput(view)
  const outputParse = webSearchOutputSchema.safeParse(rawOutput)
  if (!outputParse.success) {
    const fallbackText =
      view.canonical?.kind === 'web_search' && view.execution.output.storage === 'inline'
        ? view.execution.output.text?.trim()
        : undefined
    if (!fallbackText) return null
    return (
      <pre className="m-0 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">{fallbackText}</pre>
    )
  }

  return (
    <ul className="flex flex-col gap-0.5 p-0 text-[13px] leading-5 [&>li]:m-0 [&>li]:p-0">
      {outputParse.data.map((result: WebSearchOutputItem) => {
        const { hostname, domain } = parseResultUrl(result.url)
        return (
          <li key={result.id}>
            <Link
              href={result.url}
              className="-mx-2 flex min-w-0 items-center gap-2 rounded-md px-2 py-1 no-underline transition-colors hover:bg-accent">
              {hostname && <Favicon hostname={hostname} alt={result.title || domain} />}
              <span className="min-w-0 flex-1 truncate text-foreground">{result.title || result.url}</span>
              <span className="max-w-[40%] shrink-0 truncate text-foreground-tertiary">{domain}</span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}
