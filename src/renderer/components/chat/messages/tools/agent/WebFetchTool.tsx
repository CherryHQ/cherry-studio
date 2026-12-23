import { Globe } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useToolResult } from '@renderer/hooks/useToolResult'
import { ipcApi } from '@renderer/ipc'
import { normalizeToolOutputResponse } from '@renderer/utils/message/toolOutput'
import type { DeferredToolResultRef } from '@shared/ai/transport'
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
  return { requestUrl, source, title, code, text: toOutputText(body) }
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
    header: <FetchLabel output={output} count={pages.length} empty={empty} />,
    headerLink: single ? <PageLink page={pages[0]} /> : undefined,
    renderBody: single
      ? pages[0].text
        ? () => <PageExtract page={pages[0]} />
        : undefined
      : () => (
          <div className="space-y-2">
            {batch?.text && <PageExtract page={batch} />}
            {pages.map((page) => (
              <div key={page.requestUrl}>
                <PageLink page={page} />
                {!batch?.text && !empty && <PageExtract page={page} />}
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

export function DeferredWebFetchDetails({ input, resultRef }: { input?: unknown; resultRef: DeferredToolResultRef }) {
  const { t } = useTranslation()
  const { output, isLoading, state, generation } = useToolResult(resultRef, 'preview')
  if (isLoading || state.status === 'pending') return <span role="status">{t('common.loading')}</span>
  if (state.status !== 'ready' || state.purpose !== 'preview') {
    return <span role="status">{t('message.tools.noData')}</span>
  }
  return (
    <WebFetchDetails
      key={JSON.stringify([resultRef, generation])}
      input={input}
      resultRef={resultRef}
      preview={output}
      truncated={state.truncated}
    />
  )
}

function WebFetchDetails({
  input,
  resultRef,
  preview,
  truncated
}: {
  input: unknown
  resultRef: DeferredToolResultRef
  preview: unknown
  truncated: boolean
}) {
  const { t } = useTranslation()
  const [full, setFull] = useState<{ status: 'loading' | 'ready' | 'error'; output?: unknown }>()
  const expand = async () => {
    setFull({ status: 'loading' })
    try {
      const result = await ipcApi.request('ai.tool.get_result', { ...resultRef, purpose: 'full' })
      if (result.status !== 'ready' || result.purpose !== 'full') throw new Error(result.status)
      setFull({ status: 'ready', output: result.output })
    } catch {
      setFull({ status: 'error' })
    }
  }
  const presentation = WebFetchTool({
    input,
    output: normalizeToolOutputResponse(full?.status === 'ready' ? full.output : preview)
  })
  return (
    <div className="space-y-2">
      {presentation.renderBody?.() ?? <span role="status">{t('message.tools.noData')}</span>}
      {truncated && full?.status !== 'ready' && (
        <div className="flex items-center gap-2">
          <span role="status">{t('error.truncatedBadge')}</span>
          <Button size="sm" variant="ghost" disabled={full?.status === 'loading'} onClick={() => void expand()}>
            {t('common.expand')}
          </Button>
          {full?.status === 'loading' && <span role="status">{t('common.loading')}</span>}
          {full?.status === 'error' && <span role="status">{t('message.tools.noData')}</span>}
        </div>
      )}
    </div>
  )
}
