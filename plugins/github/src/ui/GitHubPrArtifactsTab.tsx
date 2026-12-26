import { ChevronRight, ExternalLink, GitCommitHorizontal, Info, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { Button, Tooltip } from '@cherrystudio/ui'

import { selectPrArtifacts } from '../prArtifacts'
import type { GitHubRpcContract, PrArtifact, PullRequestDetail } from '../server/rpcContract'
import { getGitHubPrResetGeneration, gitHubViewerKey, prArtifactsCache, prRevisionCacheKey } from './githubDataCache'
import { IssueMarkdownBody } from './IssueMarkdownBody'

// Untrusted reports can use inline styles and embedded images, but no scripts, network or local files.
const staticPreviewPolicy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`

type ArtifactsTabProps = {
  detail: PullRequestDetail
  onOpenUrl: (url: string) => void
}

function CommitSha({ oid }: { oid: string }) {
  return (
    <code
      title={oid}
      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs font-normal text-foreground">
      <GitCommitHorizontal aria-hidden className="size-3.5 text-muted-foreground" />
      {oid.slice(0, 7)}
    </code>
  )
}

function Report({
  artifact,
  detail,
  onOpenUrl,
  expanded,
  onToggle
}: ArtifactsTabProps & { artifact: PrArtifact; expanded: boolean; onToggle: () => void }) {
  const { t } = usePluginTranslation()
  const [source, setSource] = useState(false)
  const openLabel = t('pr.artifacts.open', { name: artifact.name })
  return (
    <div className="@container min-w-0 overflow-hidden rounded-lg border border-border">
      <div className="flex items-center gap-1 bg-background-subtle py-[3px] ps-[3px] pe-2 transition-colors hover:bg-muted">
        <button
          type="button"
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-[9px] ps-[9px] pe-3 text-start"
          onClick={() => {
            setSource(false)
            onToggle()
          }}>
          <ChevronRight className={expanded ? 'size-4 shrink-0 rotate-90' : 'size-4 shrink-0'} />
          <span className="flex min-w-0 flex-1 flex-col gap-1 @lg:flex-row @lg:items-center @lg:gap-3">
            <span className="min-w-0 truncate text-sm font-medium" title={artifact.name}>
              {artifact.name}
            </span>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {artifact.commitOid ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  {detail.headRefOid && artifact.commitOid !== detail.headRefOid && (
                    <span>{t('pr.artifacts.other_commit')}</span>
                  )}
                  <CommitSha oid={artifact.commitOid} />
                </span>
              ) : (
                <span>{t('pr.artifacts.unbound')}</span>
              )}
              {artifact.author && <span className="truncate">@{artifact.author}</span>}
            </span>
          </span>
        </button>
        {expanded && source && (
          <span className="hidden text-xs text-muted-foreground @sm:inline">
            {artifact.type === 'embedded_html' ? 'HTML' : 'Markdown'}
          </span>
        )}
        {expanded && (
          <Button variant="ghost" size="sm" onClick={() => setSource(!source)}>
            {t(source ? 'pr.artifacts.preview' : 'pr.artifacts.source')}
          </Button>
        )}
        <Tooltip content={openLabel} asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={openLabel}
            onClick={() => onOpenUrl(`${detail.url}/artifacts/${artifact.number}`)}>
            <ExternalLink className="size-3.5" />
          </Button>
        </Tooltip>
      </div>
      {expanded && (
        <div className="min-w-0 border-t border-border p-3">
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
      )}
    </div>
  )
}

export function GitHubPrArtifactsTab(props: ArtifactsTabProps) {
  const { host, owner, repo, number, headRefOid, viewerLogin } = props.detail
  const cacheKey =
    host && owner && repo && headRefOid && viewerLogin
      ? prRevisionCacheKey(gitHubViewerKey(host, viewerLogin), owner, repo, number, headRefOid)
      : undefined
  return <RevisionArtifacts key={`${viewerLogin}:${headRefOid}`} cacheKey={cacheKey} {...props} />
}

function RevisionArtifacts({ detail, onOpenUrl, cacheKey }: ArtifactsTabProps & { cacheKey?: string }) {
  const { t } = usePluginTranslation()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const [generation] = useState(getGitHubPrResetGeneration)
  const [result, setResult] = useState(() => (cacheKey ? prArtifactsCache.get(cacheKey)?.value : undefined))
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(result ? 'ready' : 'loading')
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState<number | null>()
  const { host, owner, repo, number } = detail
  const headRefOid = detail.headRefOid || undefined

  function refresh() {
    if (cacheKey) prArtifactsCache.markStale(cacheKey)
    setReload((value) => value + 1)
  }

  useEffect(() => {
    // Activity can resume a hidden child before its parent reloads the signed-in viewer.
    if (generation !== getGitHubPrResetGeneration()) return
    if (!host || !owner || !repo) {
      setStatus('error')
      return
    }
    const cached = cacheKey ? prArtifactsCache.get(cacheKey) : null
    if (cached && !cached.isStale) {
      setResult(cached.value)
      setStatus('ready')
      return
    }

    // Only an unshared request belongs to this view's lifetime.
    setStatus('loading')
    let active = true
    const controller = cacheKey ? undefined : new AbortController()
    const fetchReports = () =>
      client.pr.artifacts({ host, owner, repo, number, headRefOid }, { signal: controller?.signal })
    const request = cacheKey
      ? prArtifactsCache.fetch(cacheKey, fetchReports, { shouldCache: (response) => !response.failedQuery })
      : fetchReports()
    void request.then(
      (response) => {
        if (!active) return
        // A partial response can supplement the displayed snapshot, but never replaces a complete cache entry.
        setResult((previous) =>
          response.failedQuery && previous
            ? { ...response, reports: selectPrArtifacts(headRefOid, response.reports, previous.reports) }
            : response
        )
        setStatus('ready')
      },
      () => {
        if (active) setStatus('error')
      }
    )
    return () => {
      active = false
      controller?.abort()
    }
  }, [cacheKey, client, host, owner, repo, number, headRefOid, reload, generation])

  const loading = status === 'loading'
  const reports = result?.reports
  const warning = !loading && (status === 'error' || result?.failedQuery)
  const current = selected === null ? null : (reports?.find((item) => item.number === selected) ?? reports?.[0])
  const missingCurrent =
    headRefOid &&
    result?.failedQuery !== 'revision' &&
    reports?.length &&
    !reports.some((item) => item.commitOid === headRefOid)
  return (
    <section aria-label={t('pr.tabs.artifacts')} className="min-w-0 space-y-3">
      {(reports || loading) && (
        <div
          className={`flex items-center gap-2 text-muted-foreground ${missingCurrent ? 'rounded-lg border border-border px-3 py-2' : ''}`}>
          {missingCurrent ? (
            <>
              <Info aria-hidden className="size-4 shrink-0" />
              <p
                role="status"
                className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-foreground">
                {t('pr.artifacts.no_current')}
                <CommitSha oid={headRefOid} />
              </p>
            </>
          ) : (
            <p role="status" className="text-sm">
              {reports === undefined
                ? t('common.loading')
                : reports.length
                  ? `${t('pr.tabs.artifacts')} (${reports.length})`
                  : t('pr.artifacts.empty')}
            </p>
          )}
          {!warning && (
            <Tooltip content={t('pr.artifacts.refresh')} asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label={t('pr.artifacts.refresh')}
                disabled={loading}
                onClick={refresh}>
                <RefreshCw className={loading ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} />
              </Button>
            </Tooltip>
          )}
        </div>
      )}
      {warning && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <p role="status">{t(status === 'error' ? 'pr.artifacts.error' : 'pr.artifacts.partial')}</p>
          <Button size="sm" variant="outline" onClick={refresh}>
            {t('common.retry')}
          </Button>
          {!reports && (
            <Button variant="ghost" size="sm" onClick={() => onOpenUrl(`${detail.url}/artifacts`)}>
              <ExternalLink className="size-3.5" />
              {t('pr.open_in_browser')}
            </Button>
          )}
        </div>
      )}
      {reports?.map((item) => (
        <Report
          key={item.number}
          artifact={item}
          detail={detail}
          onOpenUrl={onOpenUrl}
          expanded={current === item}
          onToggle={() => setSelected(current === item ? null : item.number)}
        />
      ))}
    </section>
  )
}
