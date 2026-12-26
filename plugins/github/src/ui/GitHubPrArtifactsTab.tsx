import { ChevronRight, ExternalLink, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { Button, Tooltip } from '@cherrystudio/ui'

import type { GitHubRpcContract, PrArtifact, PullRequestDetail } from '../server/rpcContract'
import { IssueMarkdownBody } from './IssueMarkdownBody'

// Untrusted reports can use inline styles and embedded images, but no scripts, network or local files.
const staticPreviewPolicy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`

function Report({ artifact, url, onOpenUrl }: { artifact: PrArtifact; url: string; onOpenUrl: (url: string) => void }) {
  const { t } = usePluginTranslation()
  const [source, setSource] = useState(false)
  return (
    <div className="min-w-0 border-t border-border p-3">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {artifact.author && <span className="truncate">@{artifact.author}</span>}
        {artifact.commitOid ? (
          <code title={artifact.commitOid}>{artifact.commitOid.slice(0, 7)}</code>
        ) : (
          <span>{t('pr.artifacts.unbound')}</span>
        )}
        <div className="ms-auto flex items-center gap-1">
          <Button variant="ghost" size="sm" onClick={() => setSource(!source)}>
            {t(source ? 'pr.artifacts.preview' : 'pr.artifacts.source')}
          </Button>
          <Tooltip content={t('pr.open_in_browser')}>
            <Button variant="ghost" size="icon-sm" aria-label={t('pr.open_in_browser')} onClick={() => onOpenUrl(url)}>
              <ExternalLink className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>
      {source ? (
        <pre className="select-text whitespace-pre-wrap break-words text-xs">{artifact.body}</pre>
      ) : artifact.type === 'embedded_html' ? (
        <iframe
          className="h-[55vh] w-full rounded-md bg-white"
          title={artifact.name}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={staticPreviewPolicy + artifact.body}
        />
      ) : (
        <div className="select-text overflow-x-auto">
          <IssueMarkdownBody content={artifact.body} onOpenUrl={onOpenUrl} />
        </div>
      )}
    </div>
  )
}

export function GitHubPrArtifactsTab({
  detail,
  onOpenUrl
}: {
  detail: PullRequestDetail
  onOpenUrl: (url: string) => void
}) {
  const { t } = usePluginTranslation()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const [reports, setReports] = useState<PrArtifact[] | null>()
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState<number | null>()
  useEffect(() => {
    const { host, owner, repo, number } = detail
    if (!host || !owner || !repo) {
      setReports(null)
      return
    }
    const controller = new AbortController()
    setReports(undefined)
    void client.pr
      .artifacts(
        { host, owner, repo, number, headRefOid: detail.headRefOid || undefined },
        { signal: controller.signal }
      )
      .then(
        (items) => {
          if (!controller.signal.aborted) setReports(items)
        },
        () => {
          if (!controller.signal.aborted) setReports(null)
        }
      )
    return () => controller.abort()
  }, [client, detail, reload])

  const current = selected === null ? null : (reports?.find((item) => item.number === selected) ?? reports?.[0])
  const url = `${detail.url}/artifacts`
  return (
    <section aria-label={t('pr.tabs.artifacts')} className="min-w-0 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" size="sm" onClick={() => onOpenUrl(url)}>
          <ExternalLink className="size-3.5" />
          {t('pr.open_in_browser')}
        </Button>
        <Button variant="ghost" size="sm" disabled={reports === undefined} onClick={() => setReload(reload + 1)}>
          <RefreshCw className="size-3.5" />
          {t(reports === null ? 'common.retry' : 'common.refresh')}
        </Button>
      </div>
      {!reports?.length && (
        <p role="status" className="py-6 text-center text-xs text-muted-foreground">
          {t(reports === undefined ? 'common.loading' : reports === null ? 'pr.artifacts.error' : 'pr.artifacts.empty')}
        </p>
      )}
      {reports?.map((item) => (
        <div key={item.number} className="min-w-0 overflow-hidden rounded-lg border border-border">
          <button
            type="button"
            aria-expanded={current === item}
            className="flex w-full items-center gap-2 p-3 text-start text-sm font-medium hover:bg-muted focus-visible:outline-offset-[-2px]"
            onClick={() => setSelected(current === item ? null : item.number)}>
            <ChevronRight className={current === item ? 'size-4 shrink-0 rotate-90' : 'size-4 shrink-0'} />
            <span title={item.name} className="min-w-0 flex-1 truncate">
              {item.name}
            </span>
            <span className="text-xs text-muted-foreground">{item.type === 'embedded_html' ? 'HTML' : 'Markdown'}</span>
          </button>
          {current === item && <Report artifact={item} url={`${url}/${item.number}`} onOpenUrl={onOpenUrl} />}
        </div>
      ))}
    </section>
  )
}
