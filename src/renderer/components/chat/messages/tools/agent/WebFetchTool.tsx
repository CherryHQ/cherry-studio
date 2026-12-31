import { Globe } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import Favicon from '@renderer/components/icons/FallbackFavicon'
import { cn } from '@renderer/utils/style'
import { isPlainRecord } from '@shared/utils/type'

import { AgentToolsType, type ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { WebProviderMark } from '../shared/ProviderMark'
import { toOutputText } from '../shared/truncateOutput'
import { SourceLink } from '../webSearch/SourceLink'
import { sourceUrl } from '../webSearch/sourceUrl'

function pageResult(requestUrl: string, result: unknown) {
  const record = isPlainRecord(result) ? result : undefined
  const source = sourceUrl(typeof record?.url === 'string' ? record.url : requestUrl)
  const title =
    typeof record?.title === 'string' && !/^https?:\/\//i.test(record.title.trim()) ? record.title : undefined
  const textBlocks = Array.isArray(result)
    ? result.filter((item) => isPlainRecord(item) && item.type === 'text' && typeof item.text === 'string')
    : []
  const body =
    record?.error ??
    record?.result ??
    record?.content ??
    (typeof result === 'string' ? result : textBlocks.length ? textBlocks : '')
  const code = typeof record?.code === 'number' ? record.code : undefined
  const codeText = typeof record?.codeText === 'string' ? record.codeText.trim() : undefined
  const text = toOutputText(body).slice(0, 2000)
  return { requestUrl, source, title, code, codeText, text, hasDetails: Boolean(codeText || text) }
}

const MAX_VISIBLE_FETCH_SOURCES = 2

function PageLink({ page }: { page: ReturnType<typeof pageResult> }) {
  const { t } = useTranslation()
  const { source, title, code } = page
  if (!source) return <span>{t('message.tools.labels.webFetch')}</span>
  return (
    <SourceLink
      href={source.href}
      className="flex min-w-0 items-center gap-1.5 text-[13px] no-underline hover:underline">
      <span className="truncate">{title || source.label}</span>
      {title && <span className="truncate text-xs text-muted-foreground">{source.domain}</span>}
      {code !== undefined && <span className={code >= 400 ? 'text-destructive' : 'text-muted-foreground'}>{code}</span>}
    </SourceLink>
  )
}

function PageExtract({ page }: { page: ReturnType<typeof pageResult> }) {
  const { t } = useTranslation()
  return (
    <p className="m-0 whitespace-pre-wrap break-words text-[13px] text-muted-foreground">
      {page.codeText && <span className="block">{page.codeText}</span>}
      {page.text || (!page.codeText && t('local_agents.tool_result_unknown'))}
      {page.text.length === 2000 && '…'}
    </p>
  )
}

export function WebFetchTool({ input, output }: { input?: unknown; output?: unknown }): ResolvedAgentToolPresentation {
  const args = isPlainRecord(input) ? input : {}
  const requested: unknown[] = Array.isArray(args.urls) ? args.urls : []
  const urls = new Set(requested.filter((url): url is string => typeof url === 'string'))
  if (typeof args.url === 'string' && args.url) urls.add(args.url)
  const results = new Map<string, unknown>()
  for (const result of Array.isArray(output) ? output : [output]) {
    if (isPlainRecord(result) && typeof result.url === 'string') {
      const source = typeof result.sourceUrlIndex === 'number' ? requested[result.sourceUrlIndex] : undefined
      results.set(typeof source === 'string' ? source : result.url, result)
    }
  }
  // Older and external results may only have destination URLs. Keep missing inputs for partial batches.
  if (results.size && results.size >= urls.size) urls.clear()
  for (const url of results.keys()) urls.add(url)
  if (!urls.size) urls.add('')
  const single = urls.size === 1
  const empty = Array.isArray(output) && !output.length
  const batch = !results.size && !single ? pageResult('', output) : undefined
  const pages = Array.from(urls, (url) => pageResult(url, results.get(url) ?? (single ? output : undefined)))
  return {
    key: AgentToolsType.WebFetch,
    header: single ? (
      <FetchLabel output={output} count={pages.length} empty={empty} />
    ) : (
      <FetchSourceStack pages={pages} output={output} />
    ),
    headerLink: single ? <PageLink page={pages[0]} /> : undefined,
    renderBody: single
      ? pages[0].hasDetails
        ? () => <PageExtract page={pages[0]} />
        : undefined
      : () => (
          <div className="space-y-2">
            {batch?.hasDetails && <PageExtract page={batch} />}
            {pages.map((page) => (
              <div key={page.requestUrl}>
                <PageLink page={page} />
                {!batch?.hasDetails && !empty && <PageExtract page={page} />}
              </div>
            ))}
          </div>
        )
  }
}

function FetchLabel({ count, empty, output }: { output: unknown; count: number; empty: boolean }) {
  const { t } = useTranslation()
  return (
    <span className="flex items-center gap-1.5">
      <WebProviderMark output={output} fallback={<Globe size={14} aria-hidden />} />
      <span className="sr-only">{t('message.tools.labels.webFetch')}</span>
      {count > 1 && count}
      {empty && <span className="text-muted-foreground text-xs">{t('message.tools.noData')}</span>}
    </span>
  )
}

function FetchSourceStack({ pages, output }: { pages: ReturnType<typeof pageResult>[]; output: unknown }) {
  const { t } = useTranslation()
  const visible = pages.slice(0, MAX_VISIBLE_FETCH_SOURCES)
  const overflow = pages.length - visible.length
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="sr-only">
        {t('message.tools.labels.webFetch')} {pages.length}
      </span>
      <WebProviderMark output={output} fallback={<Globe size={14} aria-hidden className="shrink-0" />} />
      <span aria-hidden className="shrink-0 text-[13px]">
        {t('message.tools.labels.webFetch')}
      </span>
      <span aria-hidden className="flex min-w-0 items-center -space-x-8 pl-0.5">
        {visible.map((page, index) => (
          <FetchSourceChip
            key={page.requestUrl || `fetch-source-${index}`}
            page={page}
            className={index < visible.length - 1 || overflow > 0 ? 'pr-9' : undefined}
          />
        ))}
        {overflow > 0 && (
          <span className="relative flex h-6 shrink-0 items-center rounded-full border border-border-subtle bg-muted pr-2 pl-2.5 text-xs text-muted-foreground shadow-xs ring-2 ring-background">
            +{overflow}
          </span>
        )}
      </span>
    </span>
  )
}

function compactSourceLabel(source: NonNullable<ReturnType<typeof sourceUrl>>) {
  const path = source.label.slice(source.domain.length)
  const segments = path.split('/').filter(Boolean)
  return segments.length > 2 ? `${source.domain}/…/${segments.at(-1)}` : source.label
}

function FetchSourceChip({ page, className }: { page: ReturnType<typeof pageResult>; className?: string }) {
  const { t } = useTranslation()
  const { source } = page
  const label = source ? compactSourceLabel(source) : t('message.tools.labels.webFetch')
  return (
    <span
      title={source?.label ?? label}
      className={cn(
        'relative flex h-6 min-w-0 max-w-[340px] shrink items-center gap-1 rounded-full border border-border-subtle bg-card pr-2 pl-2 text-xs text-muted-foreground shadow-xs ring-2 ring-background',
        className
      )}>
      {source ? (
        <Favicon hostname={source.domain} alt="" className="size-3.5 shrink-0" />
      ) : (
        <Globe size={13} aria-hidden className="shrink-0" />
      )}
      <span className="min-w-0 truncate">{label}</span>
    </span>
  )
}
