import { ChevronRight, ExternalLink, GitCommitHorizontal, Info, RefreshCw } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'

import { Button, Tooltip } from '@cherrystudio/ui'

import { PR_ARTIFACT_CREDENTIAL_CHANGED, selectPrArtifacts } from '../prArtifacts'
import { sessionOverviewPrKey } from '../review'
import type { PrArtifact, PrArtifactsResult, PullRequestDetail } from '../server/rpcContract'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { useGitHubClient, usePageInvalidation, usePluginTranslation } from './pageApi'
import { revisionKey } from './reviewView'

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
    <div className="@container min-w-0">
      <div className="flex items-center gap-1 bg-background py-[3px] ps-[3px] pe-2 transition-colors hover:bg-resource-list-row-hover">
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
        <div className="min-w-0 border-t border-border-subtle bg-background-subtle/30 p-3">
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
  const { headRefOid, viewerLogin } = props.detail
  return <RevisionArtifacts key={`${viewerLogin}:${headRefOid}`} {...props} />
}

const ARTIFACTS_FRESH_MS = 120_000
const COMMIT_OID_RE = /^[0-9a-f]{40}$/i

function RevisionArtifacts({ detail, onOpenUrl }: ArtifactsTabProps) {
  const { t } = usePluginTranslation()
  const client = useGitHubClient()
  const [snapshot, setSnapshot] = useState<{ key: string; result: PrArtifactsResult; fetchedAt: number }>()
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const [verifiedKey, setVerifiedKey] = useState<string>()
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState<number | null>()
  const explicitRefreshRef = useRef(false)
  const needsRebindRef = useRef(true)
  const { host, owner, repo, number } = detail
  const headRefOid = detail.headRefOid || undefined
  const hasKnownRevision = Boolean(headRefOid && COMMIT_OID_RE.test(headRefOid))
  const triggerPageRefresh = usePageInvalidation(() => {
    const current = snapshotRef.current
    const isFresh =
      hasKnownRevision &&
      Boolean(current && !current.result.failedQuery && Date.now() - current.fetchedAt < ARTIFACTS_FRESH_MS)
    // Passive heartbeats and unrelated PR mutations must not clear or refetch a fresh artifact list.
    if (!explicitRefreshRef.current && isFresh) return
    setReload((value) => value + 1)
  }, sessionOverviewPrKey({ owner, repo, number }))
  const onRefreshClick = () => {
    explicitRefreshRef.current = true
    void triggerPageRefresh()
  }
  useLayoutEffect(() => {
    needsRebindRef.current = true
    return () => {
      // Withhold cached reports across Activity hide/show until the live credential is re-verified.
      needsRebindRef.current = true
      setVerifiedKey(undefined)
      if (owner && repo) void client.list.release({ part: 'reports', owner, repo, number }).catch(() => {})
    }
  }, [client, owner, repo, number])

  useLayoutEffect(() => {
    const isExplicit = explicitRefreshRef.current
    explicitRefreshRef.current = false
    if (!host || !owner || !repo) {
      setVerifiedKey(undefined)
      setStatus('error')
      return
    }
    const existing = snapshotRef.current
    const mustRebind = needsRebindRef.current
    if (mustRebind) setVerifiedKey(undefined)
    const controller = new AbortController()
    const { signal } = controller
    const load = async () => {
      let credential: string
      try {
        credential = await client.pr.artifactCredential({ host }, { signal })
      } catch {
        if (!signal.aborted) {
          // Any credential-verification failure must withhold cached reports even without a typed error code.
          setVerifiedKey(undefined)
          setStatus('error')
        }
        return
      }
      if (signal.aborted) return
      const viewKey = revisionKey(credential, owner, repo, number, headRefOid ?? '')
      const sameKey = existing?.key === viewKey
      const isFresh =
        sameKey &&
        hasKnownRevision &&
        !existing.result.failedQuery &&
        Date.now() - existing.fetchedAt < ARTIFACTS_FRESH_MS
      // Reveal the cached snapshot only after verifying the active credential matches it.
      setVerifiedKey(viewKey)
      if (!isExplicit && !mustRebind && isFresh) {
        setStatus('ready')
        return
      }
      // Rebind the active server reports reading on resume; a fresh server cache satisfies it in memory.
      setStatus(mustRebind && isFresh && !isExplicit ? 'ready' : 'loading')
      const response = await client.pr.artifacts({ host, owner, repo, number, headRefOid, credential }, { signal })
      if (signal.aborted) return
      needsRebindRef.current = false
      const fetchedAt = Date.now()
      setSnapshot((previous) => ({
        key: viewKey,
        fetchedAt,
        result:
          response.failedQuery && previous?.key === viewKey
            ? {
                ...response,
                reports:
                  response.failedQuery === 'all'
                    ? selectPrArtifacts(
                        headRefOid,
                        response.reports.filter((report) =>
                          headRefOid ? report.commitOid === headRefOid : report.commitOid !== null
                        ),
                        previous.result.reports,
                        response.reports
                      )
                    : selectPrArtifacts(headRefOid, response.reports, previous.result.reports)
              }
            : response
      }))
      setStatus('ready')
    }
    if (!existing || mustRebind) setStatus('loading')
    void load().catch((error: unknown) => {
      if (signal.aborted) return
      if ((error as { code?: string })?.code === PR_ARTIFACT_CREDENTIAL_CHANGED) setVerifiedKey(undefined)
      setStatus('error')
    })
    return () => controller.abort()
  }, [client, host, owner, repo, number, headRefOid, hasKnownRevision, reload])

  const loading = status === 'loading'
  const result = verifiedKey && snapshot?.key === verifiedKey ? snapshot.result : undefined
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
                onClick={onRefreshClick}>
                <RefreshCw className={loading ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} />
              </Button>
            </Tooltip>
          )}
        </div>
      )}
      {warning && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <p role="status">{t(status === 'error' ? 'pr.artifacts.error' : 'pr.artifacts.partial')}</p>
          <Button size="sm" variant="outline" onClick={onRefreshClick}>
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
      {reports && reports.length > 0 && (
        <div className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border-subtle">
          {reports.map((item) => (
            <Report
              key={item.number}
              artifact={item}
              detail={detail}
              onOpenUrl={onOpenUrl}
              expanded={current === item}
              onToggle={() => setSelected(current === item ? null : item.number)}
            />
          ))}
        </div>
      )}
    </section>
  )
}
