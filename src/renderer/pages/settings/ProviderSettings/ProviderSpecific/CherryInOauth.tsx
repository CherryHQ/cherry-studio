import { RefreshCw } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { Button, Skeleton } from '@cherrystudio/ui'
import { Cherryin } from '@cherrystudio/ui/icons/providers'
import { loggerService } from '@logger'
import { useProvider } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import { oauthCardClasses } from '@renderer/pages/settings/ProviderSettings/primitives/ProviderSettingsPrimitives'
import { oauthWithCherryIn } from '@renderer/services/oauth'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { getCherryInApiKeyUrl, getCherryInTopupUrl } from '@renderer/utils/cherryin'
import { cn } from '@renderer/utils/style'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'
import type { CherryInBalance } from '@shared/ipc/schemas/cherryin'
import { getCherryInApiHost } from '@shared/utils/cherryin'
import { hasApiKeys } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

const logger = loggerService.withContext('CherryInOauth')

interface CherryInOauthProps {
  providerId: string
}

function formatCurrency(value: number | null | undefined): string {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return '-'
  }

  return `$${value.toFixed(2)}`
}

const CherryInOauth: FC<CherryInOauthProps> = ({ providerId }) => {
  const { provider, updateProvider, addApiKey, deleteApiKey } = useProvider(providerId)
  const { t } = useTranslation()
  // The host stored in the provider's endpoint configs (chosen in the API
  // address dropdown) drives OAuth, balance, logout and console links alike.
  const apiHost = getCherryInApiHost(provider)

  const [isLoggingIn, setIsLoggingIn] = useState(false)
  const [isCancellingLogin, setIsCancellingLogin] = useState(false)
  const [isLoggingOut, setIsLoggingOut] = useState(false)
  const [isLoadingData, setIsLoadingData] = useState(false)
  const [balanceInfo, setBalanceInfo] = useState<CherryInBalance | null>(null)
  // Host the displayed balance was fetched from. A balance loaded on host A
  // must not stay on screen after the user switches to host B (top-up and
  // attribution already point at B); it shows again only when B's own fetch
  // lands, while a same-host refresh keeps showing the current data.
  const [balanceHost, setBalanceHost] = useState<string | null>(null)
  const visibleBalanceInfo = balanceHost === apiHost ? balanceInfo : null
  const [oauthTokenOverride, setOauthTokenOverride] = useState<boolean | null>(null)
  // `oauth.has_token` returns only a boolean — the access/refresh tokens stay in
  // the main process and never reach the renderer (null = status not loaded yet).
  const [remoteHasOAuthToken, setRemoteHasOAuthToken] = useState<boolean | null>(null)
  const topupInProgressRef = useRef(false)
  const fetchRequestIdRef = useRef(0)
  const signInRequestIdRef = useRef<string | null>(null)
  // Latest selected host, readable from in-flight async work (e.g. a login
  // started on host A completing after the user switched to host B) so those
  // completions fetch/check against B instead of the captured A.
  const apiHostRef = useRef(apiHost)
  apiHostRef.current = apiHost

  const refreshHasToken = useCallback(async () => {
    try {
      setRemoteHasOAuthToken(await ipcApi.request('oauth.has_token', { providerId: SystemProviderIds.cherryin }))
    } catch (error) {
      logger.warn('Failed to check CherryIN OAuth token status:', error as Error)
      setRemoteHasOAuthToken(false)
    }
  }, [])

  useEffect(() => {
    void refreshHasToken()
  }, [refreshHasToken])

  const hasKeys = provider ? hasApiKeys(provider) : false
  const hasOAuthToken = oauthTokenOverride ?? remoteHasOAuthToken ?? false

  const fetchData = useCallback(async () => {
    // Resolve the host at call time (via the ref), not from the closure that
    // started an async operation: a reauthorization started on host A and
    // completing after a switch to B must refresh B's balance, not overwrite
    // it with A's. A host switch starts a new fetch while the previous one
    // may still be in flight; drop responses whose host is no longer
    // selected so they cannot overwrite the new host's balance (or clear
    // it on failure).
    const targetHost = apiHostRef.current
    const requestId = ++fetchRequestIdRef.current
    setIsLoadingData(true)
    try {
      const balance = await ipcApi.request('cherryin.get_balance', { apiHost: targetHost })
      if (fetchRequestIdRef.current !== requestId || apiHostRef.current !== targetHost) return
      setBalanceInfo(balance)
      setBalanceHost(targetHost)
    } catch (error) {
      if (fetchRequestIdRef.current !== requestId || apiHostRef.current !== targetHost) return
      logger.warn('Failed to fetch balance:', error as Error)
      setBalanceInfo(null)
      setBalanceHost(targetHost)
    } finally {
      if (fetchRequestIdRef.current === requestId) setIsLoadingData(false)
    }
  }, [])

  useEffect(() => {
    if (hasOAuthToken) {
      void fetchData()
    } else {
      setBalanceInfo(null)
      setBalanceHost(null)
    }
    // fetchData is stable (reads the current host from a ref); list apiHost
    // so a host switch still refetches.
  }, [fetchData, hasOAuthToken, apiHost])

  useEffect(() => {
    if (oauthTokenOverride !== null && remoteHasOAuthToken !== null && remoteHasOAuthToken === oauthTokenOverride) {
      setOauthTokenOverride(null)
    }
  }, [oauthTokenOverride, remoteHasOAuthToken])

  // Top-up happens in the system browser,
  // so the balance refresh must wait for the user to come back.
  useEffect(() => {
    const handleWindowFocus = () => {
      if (topupInProgressRef.current) {
        topupInProgressRef.current = false
        void fetchData()
      }
    }
    window.addEventListener('focus', handleWindowFocus)
    return () => window.removeEventListener('focus', handleWindowFocus)
  }, [fetchData])

  const handleOAuthLogin = useCallback(async () => {
    if (signInRequestIdRef.current) return

    const requestId = crypto.randomUUID()
    signInRequestIdRef.current = requestId
    setIsLoggingIn(true)
    try {
      const apiKeys = await oauthWithCherryIn(
        async (apiKeys: string) => {
          const keys = apiKeys
            .split(',')
            .map((key) => key.trim())
            .filter(Boolean)

          await Promise.all(keys.map((key) => addApiKey(key, 'OAuth')))
          await updateProvider({ isEnabled: true })
        },
        {
          oauthServer: apiHost,
          apiHost,
          requestId
        }
      )
      setOauthTokenOverride(true)
      void refreshHasToken()
      if (hasOAuthToken) void fetchData()
      if (apiKeys) toast.success(t('auth.get_key_success'))
    } catch (error) {
      if (error instanceof IpcError && error.code === oauthErrorCodes.SIGN_IN_CANCELLED) return
      void refreshHasToken()
      logger.error('OAuth error:', error as Error)
      toast.error(t('settings.provider.oauth.error'))
    } finally {
      if (signInRequestIdRef.current === requestId) {
        signInRequestIdRef.current = null
        setIsLoggingIn(false)
      }
    }
  }, [addApiKey, apiHost, fetchData, hasOAuthToken, refreshHasToken, t, updateProvider])

  const handleCancelLogin = useCallback(async () => {
    const requestId = signInRequestIdRef.current
    if (!requestId) return

    setIsCancellingLogin(true)
    try {
      await ipcApi.request('oauth.cancel_sign_in', { providerId: SystemProviderIds.cherryin, requestId })
    } catch (error) {
      logger.error('Failed to cancel CherryIN OAuth login:', error as Error)
      toast.error(t('settings.provider.oauth.error'))
    } finally {
      setIsCancellingLogin(false)
    }
  }, [t])

  const handleLogout = useCallback(async () => {
    const confirmed = await popup.confirm({
      title: t('settings.provider.oauth.logout'),
      content: t('settings.provider.oauth.logout_confirm'),
      centered: true
    })
    if (!confirmed) return

    setIsLoggingOut(true)

    try {
      await ipcApi.request('cherryin.logout', { apiHost })
      setOauthTokenOverride(false)
      setBalanceInfo(null)
      setBalanceHost(null)

      void refreshHasToken()

      const oauthKeys = provider?.apiKeys.filter((key) => key.label === 'OAuth') ?? []
      const deleteResults = await Promise.allSettled(oauthKeys.map((key) => deleteApiKey(key.id)))
      const rejectedDeletes = deleteResults.filter((result) => result.status === 'rejected')
      if (rejectedDeletes.length > 0) {
        logger.warn(`Failed to delete ${rejectedDeletes.length} CherryIN OAuth key(s) after logout`)
        toast.warning(t('settings.provider.oauth.logout_warning'))
        return
      }

      toast.success(t('settings.provider.oauth.logout_success'))
    } catch (error) {
      logger.error('Logout error:', error as Error)
      toast.warning(t('settings.provider.oauth.logout_warning'))
    } finally {
      setIsLoggingOut(false)
    }
  }, [apiHost, deleteApiKey, provider?.apiKeys, refreshHasToken, t])

  const handleTopup = useCallback(() => {
    topupInProgressRef.current = true
    void openExternalWebsite(getCherryInTopupUrl(apiHost))
  }, [apiHost])

  if (!provider) {
    return null
  }

  if (remoteHasOAuthToken === null && oauthTokenOverride === null) {
    return (
      <div className={oauthCardClasses.container}>
        <div className={oauthCardClasses.shell}>
          <Skeleton className="h-5 w-55" />
          <Skeleton className="mt-2 h-4 w-full" />
          <Skeleton className="mt-2 h-4 w-[82%]" />
        </div>
      </div>
    )
  }

  const authorizeActions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant={hasOAuthToken ? 'outline' : 'emphasis'}
        onClick={handleOAuthLogin}
        disabled={isLoggingIn || isLoggingOut}>
        {isLoggingIn ? <RefreshCw className="size-4 animate-spin" aria-hidden /> : null}
        {t('settings.provider.oauth.cherryIn.login_button')}
      </Button>
      {isLoggingIn ? (
        <Button variant="outline" onClick={handleCancelLogin} disabled={isCancellingLogin}>
          {t('common.cancel')}
        </Button>
      ) : null}
    </div>
  )

  if (!hasOAuthToken) {
    return (
      <div className={oauthCardClasses.container}>
        <div className={oauthCardClasses.shell}>
          <div className={oauthCardClasses.loggedInRow}>
            <div className={oauthCardClasses.profileMeta}>
              <Cherryin.Avatar shape="circle" size={40} />
              <div className={oauthCardClasses.nameBlock}>
                <div className={oauthCardClasses.loggedInName}>
                  {t('settings.provider.oauth.cherryIn.not_logged_in')}
                </div>
                <div className={cn(oauthCardClasses.loggedInEmail, 'text-muted-foreground')}>
                  {t('settings.provider.oauth.cherryIn.tagline')}
                </div>
              </div>
            </div>
            {authorizeActions}
          </div>
        </div>
      </div>
    )
  }

  const profileName =
    visibleBalanceInfo?.profile?.displayName ||
    visibleBalanceInfo?.profile?.username ||
    visibleBalanceInfo?.profile?.email ||
    provider.name
  const profileEmail = visibleBalanceInfo?.profile?.email || t('settings.provider.oauth.cherryIn.logged_in')
  const profileGroup =
    visibleBalanceInfo?.profile?.group && visibleBalanceInfo.profile.group !== 'default'
      ? visibleBalanceInfo.profile.group
      : null

  return (
    <div className={oauthCardClasses.container}>
      <div className={cn(oauthCardClasses.shellLoggedIn, 'text-muted-foreground')}>
        <div className={oauthCardClasses.loggedInRow}>
          <div className={oauthCardClasses.profileMeta}>
            <Cherryin.Avatar shape="circle" size={40} />
            <div className={oauthCardClasses.nameBlock}>
              <div className={oauthCardClasses.nameRow}>
                <div className={cn(oauthCardClasses.loggedInName, 'text-foreground')}>{profileName}</div>
                {profileGroup ? <span className={oauthCardClasses.badge}>{profileGroup}</span> : null}
              </div>
              <div className={cn(oauthCardClasses.loggedInEmail, 'text-muted-foreground')}>{profileEmail}</div>
            </div>
          </div>
          <div className={cn(oauthCardClasses.loggedInActions, 'gap-1.5')}>
            <div className={cn(oauthCardClasses.inlineBalanceBlock, 'mr-1 flex items-baseline gap-1.5 text-left')}>
              <p className={cn(oauthCardClasses.inlineBalanceLabel, 'text-muted-foreground')}>
                {t('settings.provider.oauth.balance')}
              </p>
              <div className={cn(oauthCardClasses.inlineBalanceValue, 'text-foreground')}>
                {isLoadingData && !visibleBalanceInfo ? (
                  <Skeleton className={`${oauthCardClasses.balanceValueSkeleton} h-5`} />
                ) : (
                  formatCurrency(visibleBalanceInfo?.balance)
                )}
              </div>
            </div>
            <Button
              className={cn(oauthCardClasses.topupPrimaryButton, 'h-7 px-2.5 py-0')}
              onClick={handleTopup}
              size="sm"
              variant="default">
              {t('settings.provider.oauth.topup')}
            </Button>
            <Button
              className={cn(oauthCardClasses.logoutCompact, 'h-7 px-2 py-0 text-muted-foreground')}
              disabled={isLoggingOut || isLoggingIn}
              onClick={handleLogout}
              variant="ghost">
              {t('settings.provider.oauth.logout')}
            </Button>
          </div>
        </div>
        {!hasKeys ? (
          <div className="mt-3 flex flex-col items-start gap-2 border-border border-t pt-3">
            <p className="text-sm">{t('settings.provider.oauth.cherryIn.missing_keys')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => void openExternalWebsite(getCherryInApiKeyUrl(apiHost))}>
                {t('settings.provider.get_api_key')}
              </Button>
              {authorizeActions}
            </div>
          </div>
        ) : null}
        <p className={cn(oauthCardClasses.serviceAttribution, 'text-muted-foreground')}>
          <Trans
            i18nKey="settings.provider.oauth.cherryIn.service_attribution"
            values={{ host: new URL(apiHost).hostname }}
            components={{
              link: (
                <a
                  key="cherryin-service-link"
                  className={cn(oauthCardClasses.serviceLink, 'text-muted-foreground')}
                  href={apiHost}
                  rel="noreferrer"
                  target="_blank"
                />
              )
            }}
          />
        </p>
      </div>
    </div>
  )
}

export default CherryInOauth
