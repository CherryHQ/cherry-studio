import { Globe } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { isPlainRecord } from '@shared/utils/type'

import { AgentToolsType, type ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { toOutputText } from '../shared/truncateOutput'
import { SourceLink } from '../webSearch/SourceLink'
import { sourceUrl } from '../webSearch/sourceUrl'

function pageResult(url: string, result: unknown) {
  const source = sourceUrl(url)
  const record = isPlainRecord(result) ? result : undefined
  const title = typeof record?.title === 'string' && record.title !== url ? record.title : undefined
  const body = record?.error ?? record?.result ?? record?.content ?? (typeof result === 'string' ? result : '')
  const code = typeof record?.code === 'number' ? record.code : undefined
  return { source, title, code, text: toOutputText(body).slice(0, 2000) }
}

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
      {page.text || t('local_agents.tool_result_unknown')}
      {page.text.length === 2000 && '…'}
    </p>
  )
}

export function WebFetchTool({ input, output }: { input?: unknown; output?: unknown }): ResolvedAgentToolPresentation {
  const args = isPlainRecord(input) ? input : {}
  const urls = new Set<string>(
    Array.isArray(args.urls) ? args.urls.filter((url): url is string => typeof url === 'string') : []
  )
  if (typeof args.url === 'string' && args.url) urls.add(args.url)
  const results = new Map<string, unknown>()
  for (const result of Array.isArray(output) ? output : [output]) {
    if (isPlainRecord(result) && typeof result.url === 'string') {
      urls.add(result.url)
      results.set(result.url, result)
    }
  }
  if (!urls.size) urls.add('')
  const pages = Array.from(urls, (url) => pageResult(url, results.get(url) ?? (urls.size === 1 ? output : undefined)))
  const single = pages.length === 1
  return {
    key: AgentToolsType.WebFetch,
    header: (
      <span className="flex items-center gap-1.5">
        <Globe size={14} aria-hidden />
        {!single && pages.length}
      </span>
    ),
    headerLink: single ? <PageLink page={pages[0]} /> : undefined,
    renderBody: single
      ? pages[0].text
        ? () => <PageExtract page={pages[0]} />
        : undefined
      : () => (
          <div className="space-y-2">
            {pages.map((page, index) => (
              <div key={page.source?.href ?? index}>
                <PageLink page={page} />
                <PageExtract page={page} />
              </div>
            ))}
          </div>
        )
  }
}
