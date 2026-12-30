import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  PowerOff,
  RefreshCw,
  XCircle
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { Button, Tooltip } from '@cherrystudio/ui'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@renderer/hooks/plugins/pluginScope'
import type { PluginSettingsComponentProps } from '@renderer/utils/pluginUi'

import type { VcsEnvStatus, VcsRpcContract } from './contract'

const TONE = {
  neutral: { band: 'border-border-subtle bg-muted/40', chip: 'border-border-subtle text-muted-foreground' },
  success: { band: 'border-success-border bg-success-subtle', chip: 'border-success-border text-success' },
  warning: { band: 'border-warning-border bg-warning-subtle', chip: 'border-warning-border text-warning' },
  error: { band: 'border-error-border bg-error-subtle', chip: 'border-error-border text-error' }
} as const

export function VcsSettingsCard({ enabled = true, settingsRevision = 0 }: PluginSettingsComponentProps) {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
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

  const checking = enabled && !pluginDisabled && loading && !status

  const state =
    pluginDisabled || !enabled
      ? { tone: 'neutral' as const, Icon: PowerOff, spin: false, label: t('settings.status.disabled_badge') }
      : checking
        ? { tone: 'neutral' as const, Icon: Loader2, spin: true, label: t('common.loading') }
        : status?.installed
          ? { tone: 'success' as const, Icon: CheckCircle2, spin: false, label: t('settings.status.ready') }
          : status?.reason === 'macos_clt_missing'
            ? { tone: 'warning' as const, Icon: AlertTriangle, spin: false, label: t('settings.status.clt_missing') }
            : { tone: 'error' as const, Icon: XCircle, spin: false, label: t('settings.status.missing') }

  return (
    <div className="overflow-hidden rounded-xl border border-border/60 dark:border-border/80">
      <div className={`flex flex-wrap items-start justify-between gap-3 border-b px-4 py-3 ${TONE[state.tone].band}`}>
        <div className="flex min-w-0 items-start gap-3">
          <div
            className={`flex size-9 shrink-0 items-center justify-center rounded-lg border bg-background ${TONE[state.tone].chip}`}>
            <state.Icon className={`size-4${state.spin ? ' animate-spin' : ''}`} />
          </div>
          <div className="min-w-0">
            <div className="text-[15px] leading-5 font-medium text-foreground">{state.label}</div>
            <p className="mt-0.5 text-xs leading-4.5 text-muted-foreground">{t('settings.status.subtitle')}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Tooltip title={t('settings.status.install_docs')} asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground hover:text-foreground"
              aria-label={t('settings.status.install_docs')}
              onClick={() => void windowApi?.openExternalUrl('https://git-scm.com/downloads').catch(() => {})}>
              <ExternalLink className="size-3.5" />
            </Button>
          </Tooltip>
          <Button variant="outline" size="sm" disabled={loading || !enabled} onClick={() => void refresh()}>
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
            <span>{t('settings.status.recheck')}</span>
          </Button>
        </div>
      </div>

      <div
        style={{ backgroundColor: 'var(--settings-group-background, var(--card))' }}
        className="flex flex-col gap-3 px-4 py-3.5 empty:hidden">
        {(pluginDisabled || !enabled) && (
          <p className="text-xs text-muted-foreground">{t('settings.status.enable_hint')}</p>
        )}

        {checking && (
          <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
            {Array.from({ length: 3 }, (_, index) => (
              <div key={index} className={index === 2 ? 'min-w-0 sm:col-span-2' : 'min-w-0'}>
                <div className="h-3 w-16 animate-pulse rounded bg-muted motion-reduce:animate-none" />
                <div className="mt-1.5 h-4 w-40 animate-pulse rounded bg-muted motion-reduce:animate-none" />
              </div>
            ))}
          </div>
        )}

        {!pluginDisabled && enabled && status && (
          <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
            <div className="min-w-0">
              <div className="text-xs leading-4 text-muted-foreground">{t('settings.status.version_label')}</div>
              <div className="mt-0.5 truncate font-mono text-[13px] leading-4.5 text-foreground">
                {status.version ? `v${status.version}` : '—'}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs leading-4 text-muted-foreground">{t('settings.status.binary_label')}</div>
              <div
                className="mt-0.5 truncate font-mono text-[13px] leading-4.5 text-foreground"
                title={status.binaryPath ?? undefined}>
                {status.binaryPath ?? '—'}
              </div>
            </div>
            <div className="min-w-0 sm:col-span-2">
              <div className="text-xs leading-4 text-muted-foreground">{t('settings.status.worktrees_root_label')}</div>
              <div
                className="mt-0.5 truncate font-mono text-[13px] leading-4.5 text-foreground"
                title={status.worktreesRoot}>
                {status.worktreesRoot}
              </div>
            </div>
          </div>
        )}

        {!pluginDisabled && enabled && status && !status.installed && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3 text-xs text-muted-foreground">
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

        {errorMessage && (
          <div className="flex items-start gap-2 rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-xs text-error-subtle-foreground">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 break-all">{errorMessage}</span>
          </div>
        )}
      </div>
    </div>
  )
}
