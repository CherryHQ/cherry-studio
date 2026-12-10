import { AlertTriangle, Check, CheckCircle2, Copy, ExternalLink, RefreshCw, Terminal, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type PluginSettingsComponentProps,
  useHostActions,
  usePluginRpcClient,
  usePluginTranslation
} from '@cherrystudio/plugin-sdk/ui'
import { Badge, Button, Tooltip } from '@cherrystudio/ui'

import type { VcsEnvStatus, VcsRpcContract } from '../server/rpcContract'

export function VcsSettingsCard({ enabled = true, settingsRevision = 0 }: PluginSettingsComponentProps) {
  const { t } = usePluginTranslation()
  const { openExternalUrl } = useHostActions()
  const client = usePluginRpcClient<VcsRpcContract>()
  const [loading, setLoading] = useState(enabled)
  const [pluginDisabled, setPluginDisabled] = useState(!enabled)
  const [status, setStatus] = useState<VcsEnvStatus | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [copiedCommand, setCopiedCommand] = useState(false)
  const requestIdRef = useRef(0)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const refresh = useCallback(async () => {
    const requestId = ++requestIdRef.current
    if (!enabled) {
      setLoading(false)
      setPluginDisabled(true)
      setErrorMessage(null)
      return
    }
    setLoading(true)
    setPluginDisabled(false)
    setErrorMessage(null)
    try {
      const next = await client.env.status({})
      if (requestId !== requestIdRef.current) return
      setStatus(next)
    } catch (err) {
      if (requestId !== requestIdRef.current) return
      const code = (err as { code?: string })?.code
      if (code === PluginErrorCode.UNAVAILABLE) {
        setPluginDisabled(true)
        setStatus(null)
      } else {
        setErrorMessage(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }, [client, enabled])

  useEffect(() => {
    void refresh()
  }, [refresh, settingsRevision])

  const handleCopyInstallCommand = async () => {
    try {
      await navigator.clipboard?.writeText('xcode-select --install')
      setCopiedCommand(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCommand(false)
        copyTimerRef.current = null
      }, 1800)
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  return (
    <div
      style={{ backgroundColor: 'var(--settings-group-background, var(--card))' }}
      className="rounded-xl border border-border/60 bg-card px-4 py-3.5 dark:border-border/80">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-background-subtle text-foreground">
            <Terminal className="size-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">{t('settings.status.title')}</span>
              {pluginDisabled || !enabled ? (
                <Badge variant="outline" className="h-5 px-1.5 py-0 text-[11px] font-normal text-muted-foreground">
                  {t('settings.status.disabled_badge')}
                </Badge>
              ) : status?.installed ? (
                <Badge className="h-5 gap-1 border-success-border bg-success-subtle px-1.5 py-0 text-[11px] font-normal text-success-subtle-foreground">
                  <CheckCircle2 className="size-3" />
                  {t('settings.status.ready')}
                </Badge>
              ) : status?.reason === 'macos_clt_missing' ? (
                <Badge className="h-5 gap-1 border-warning-border bg-warning-subtle px-1.5 py-0 text-[11px] font-normal text-warning-subtle-foreground">
                  <AlertTriangle className="size-3" />
                  {t('settings.status.clt_missing')}
                </Badge>
              ) : status ? (
                <Badge className="h-5 gap-1 border-error-border bg-error-subtle px-1.5 py-0 text-[11px] font-normal text-error-subtle-foreground">
                  <XCircle className="size-3" />
                  {t('settings.status.missing')}
                </Badge>
              ) : null}
            </div>
            <p className="mt-1 text-xs leading-4.5 text-muted-foreground">{t('settings.status.subtitle')}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!pluginDisabled && enabled && status && !status.installed && (
            <Tooltip title={t('settings.status.install_docs')} asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground"
                aria-label={t('settings.status.install_docs')}
                onClick={() => void openExternalUrl('https://git-scm.com/downloads')}>
                <ExternalLink className="size-3.5" />
              </Button>
            </Tooltip>
          )}
          <Button variant="outline" size="sm" disabled={loading || !enabled} onClick={() => void refresh()}>
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
            <span>{t('settings.status.recheck')}</span>
          </Button>
        </div>
      </div>

      {(pluginDisabled || !enabled) && (
        <p className="mt-3 text-xs text-muted-foreground">{t('settings.status.enable_hint')}</p>
      )}

      {!pluginDisabled && enabled && status && (
        <div className="mt-3 space-y-2.5 rounded-lg border border-border-subtle/60 bg-background-subtle/80 px-3.5 py-2.5">
          <div className="grid grid-cols-1 gap-x-6 gap-y-2.5 sm:grid-cols-2">
            <div className="min-w-0">
              <div className="text-[11px] leading-4 text-muted-foreground">{t('settings.status.version_label')}</div>
              <div className="mt-0.5 truncate font-mono text-xs text-foreground">
                {status.version ? `v${status.version}` : '—'}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-[11px] leading-4 text-muted-foreground">{t('settings.status.binary_label')}</div>
              <div className="mt-0.5 truncate font-mono text-xs text-foreground" title={status.binaryPath ?? undefined}>
                {status.binaryPath ?? '—'}
              </div>
            </div>
            <div className="min-w-0 sm:col-span-2">
              <div className="text-[11px] leading-4 text-muted-foreground">
                {t('settings.status.worktrees_root_label')}
              </div>
              <div className="mt-0.5 truncate font-mono text-xs text-foreground" title={status.worktreesRoot}>
                {status.worktreesRoot}
              </div>
            </div>
          </div>

          {!status.installed && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2 text-xs text-muted-foreground">
              <span>
                {status.reason === 'macos_clt_missing'
                  ? t('settings.status.clt_hint')
                  : t('settings.status.missing_hint')}
              </span>
              {status.reason === 'macos_clt_missing' && (
                <button
                  type="button"
                  onClick={() => void handleCopyInstallCommand()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-card px-2 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:bg-muted/60">
                  <span>xcode-select --install</span>
                  {copiedCommand ? (
                    <Check className="size-3 text-success" />
                  ) : (
                    <Copy className="size-3 text-muted-foreground" />
                  )}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {errorMessage && <p className="mt-3 text-xs text-error">{errorMessage}</p>}
    </div>
  )
}
