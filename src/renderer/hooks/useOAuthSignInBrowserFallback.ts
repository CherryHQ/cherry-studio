import { type RefObject, useCallback, useEffect, useState } from 'react'

import { ipcApi, useIpcOn } from '@renderer/ipc'

/**
 * Browser fallback for a provider sign-in that runs in the main process (Codex, Grok, CherryIN).
 * `requestIdRef` holds the id this window registered for the sign-in; `active` is true while it waits.
 */
export function useOAuthSignInBrowserFallback(
  providerId: string,
  requestIdRef: RefObject<string | null>,
  active: boolean
) {
  const [openFailed, setOpenFailed] = useState(false)

  useEffect(() => {
    if (!active) setOpenFailed(false)
  }, [active])

  useIpcOn('oauth.sign_in.browser_open_failed', (payload) => {
    if (active && payload.providerId === providerId) setOpenFailed(true)
  })

  const copyLink = useCallback(async () => {
    const requestId = requestIdRef.current
    if (!requestId) return 'inactive'
    return (await ipcApi.request('oauth.sign_in.copy_link', { providerId, requestId })).outcome
  }, [providerId, requestIdRef])

  const reopenBrowser = useCallback(async () => {
    const requestId = requestIdRef.current
    if (!requestId) return 'inactive'
    const { outcome } = await ipcApi.request('oauth.sign_in.reopen_browser', { providerId, requestId })
    if (outcome !== 'inactive') setOpenFailed(outcome === 'failed')
    return outcome
  }, [providerId, requestIdRef])

  return { openFailed: active && openFailed, copyLink, reopenBrowser }
}
