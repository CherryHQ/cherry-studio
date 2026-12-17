import { CheckCircle2, RefreshCw, Terminal, XCircle } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
import { Badge, Button } from '@cherrystudio/ui'

import type { GhAuthStatus, GitHubRpcContract } from '../server/rpcContract'

export function GitHubSettingsCard() {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const [loading, setLoading] = useState(true)
  const [pluginDisabled, setPluginDisabled] = useState(false)
  const [status, setStatus] = useState<GhAuthStatus | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setPluginDisabled(false)
    setErrorMessage(null)
    try {
      const next = await client.auth.status({})
      setStatus(next)
    } catch (err) {
      const code = (err as { code?: string })?.code
      if (code === PluginErrorCode.UNAVAILABLE) {
        setPluginDisabled(true)
        setStatus(null)
      } else {
        setErrorMessage(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setLoading(false)
    }
  }, [client])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <Terminal className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-foreground">{t('settings.status.title')}</span>
              {pluginDisabled ? (
                <Badge variant="outline">{t('settings.status.disabled_badge')}</Badge>
              ) : status?.installed && status.authenticated ? (
                <Badge className="gap-1 border-success-border bg-success-subtle text-success-subtle-foreground">
                  <CheckCircle2 className="size-3" />
                  {t('settings.status.connected')}
                </Badge>
              ) : status ? (
                <Badge className="gap-1 border-error-border bg-error-subtle text-error-subtle-foreground">
                  <XCircle className="size-3" />
                  {status.installed ? t('settings.status.unauthenticated') : t('settings.status.missing')}
                </Badge>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{t('settings.status.subtitle')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void windowApi?.openExternalUrl('https://cli.github.com/').catch(() => {})}>
            {t('setup.open_docs')}
          </Button>
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void refresh()}>
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
            <span>{t('common.recheck')}</span>
          </Button>
        </div>
      </div>

      {pluginDisabled && <p className="mt-3 text-xs text-muted-foreground">{t('settings.status.enable_hint')}</p>}

      {!pluginDisabled && status && (
        <div className="mt-3 space-y-1.5 rounded-lg bg-background-subtle px-3 py-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('settings.status.host_label')}</span>
            <span className="font-mono text-foreground">{status.host}</span>
          </div>
          {status.username && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground">{t('settings.status.account_label')}</span>
              <span className="font-mono text-foreground">@{status.username}</span>
            </div>
          )}
          {status.binaryPath && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground">{t('settings.status.binary_label')}</span>
              <span className="truncate font-mono text-foreground">{status.binaryPath}</span>
            </div>
          )}
          {status.version && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground">{t('settings.status.version_label')}</span>
              <span className="font-mono text-foreground">v{status.version}</span>
            </div>
          )}
          {!status.authenticated && (
            <div className="pt-1 text-muted-foreground">
              {status.installed ? t('setup.login_hint') : t('setup.install_hint')}
            </div>
          )}
        </div>
      )}

      {errorMessage && <p className="mt-3 text-xs text-error">{errorMessage}</p>}
    </div>
  )
}
