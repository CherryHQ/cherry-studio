import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import i18n, { getLanguageCode } from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import type { ApiKeyEntry } from '@shared/data/types/provider'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

const logger = loggerService.withContext('oauth')

const PPIO_CLIENT_ID = '37d0828c96b34936a600b62c'
const PPIO_APP_SECRET = import.meta.env.RENDERER_VITE_PPIO_APP_SECRET || ''

const OAUTH_POPUP_TIMEOUT_MS = 10 * 60 * 1000
const OAUTH_POPUP_CLOSE_POLL_MS = 500
const OAUTH_POPUP_FEATURES =
  'width=720,height=720,toolbar=no,location=no,status=no,menubar=no,scrollbars=yes,resizable=yes,alwaysOnTop=yes,alwaysRaised=yes'

type SecretKeyOAuthPayload = [{ secretKey: string }, ...unknown[]]

interface AihubmixOAuthPayload {
  key: 'cherry_studio_oauth_callback'
  data?: unknown
}

interface NestedApiKeyOAuthPayload {
  data: { apikey: string }
}

interface PopupMessageOAuthOptions<T> {
  authUrl: string
  popupName: string
  matches: (data: unknown) => data is T
  getKey: (data: T) => string | Promise<string>
  setKey: (key: string) => void | Promise<void>
  onError?: (error: unknown) => void
}

/** Owns the active popup flows so replacement and teardown stay lifecycle-safe. */
class OAuthPopupFlowManager {
  readonly #cleanups = new Map<string, () => void>()

  retire(popupName: string): void {
    this.#cleanups.get(popupName)?.()
  }

  register(popupName: string, cleanup: () => void): void {
    this.retire(popupName)
    this.#cleanups.set(popupName, cleanup)
  }

  release(popupName: string, cleanup: () => void): void {
    if (this.#cleanups.get(popupName) === cleanup) this.#cleanups.delete(popupName)
  }
}

const oauthPopupFlowManager = new OAuthPopupFlowManager()

function openNamedPopup(authUrl: string, popupName: string, features: string): Window | null {
  const popup = window.open(authUrl, popupName, features)
  // Only retire the current flow once its replacement actually opens.
  if (popup) oauthPopupFlowManager.retire(popupName)
  return popup
}

function isSecretKeyOAuthPayload(data: unknown): data is SecretKeyOAuthPayload {
  return (
    Array.isArray(data) &&
    data.length > 0 &&
    typeof data[0] === 'object' &&
    data[0] !== null &&
    typeof (data[0] as { secretKey?: unknown }).secretKey === 'string'
  )
}

function isAihubmixOAuthPayload(data: unknown): data is AihubmixOAuthPayload {
  return typeof data === 'object' && data !== null && (data as { key?: unknown }).key === 'cherry_studio_oauth_callback'
}

function isNestedApiKeyOAuthPayload(data: unknown): data is NestedApiKeyOAuthPayload {
  if (typeof data !== 'object' || data === null) return false
  const nestedData = (data as { data?: unknown }).data
  return (
    typeof nestedData === 'object' &&
    nestedData !== null &&
    typeof (nestedData as { apikey?: unknown }).apikey === 'string'
  )
}

function startPopupMessageOAuth<T>({
  authUrl,
  popupName,
  matches,
  getKey,
  setKey,
  onError
}: PopupMessageOAuthOptions<T>): void {
  const popup = openNamedPopup(authUrl, popupName, OAUTH_POPUP_FEATURES)
  if (!popup) return
  const openedPopup = popup

  const expectedOrigin = new URL(authUrl.trim()).origin
  let active = true
  let listening = true
  let processingCallback = false

  const stopListening = () => {
    if (!listening) return
    listening = false
    window.removeEventListener('message', messageHandler)
  }

  const finish = () => {
    if (!active) return
    active = false
    stopListening()
    window.clearInterval(closePollId)
    window.clearTimeout(timeoutId)
    oauthPopupFlowManager.release(popupName, finish)
  }

  function messageHandler(event: MessageEvent): void {
    const data: unknown = event.data
    if (!active || event.source !== openedPopup || event.origin !== expectedOrigin || !matches(data)) return

    // A recognized callback is terminal. Stop accepting duplicate messages,
    // but let its async payload work finish even when the callback page closes.
    processingCallback = true
    stopListening()

    void Promise.resolve()
      .then(() => getKey(data))
      .then(async (key) => {
        if (!active) return
        await setKey(key)
        if (!active) return
        openedPopup.close()
        finish()
      })
      .catch((error) => {
        if (!active) return
        openedPopup.close()
        onError?.(error)
        finish()
      })
  }

  const closePollId = window.setInterval(() => {
    if (openedPopup.closed && !processingCallback) finish()
  }, OAUTH_POPUP_CLOSE_POLL_MS)
  const timeoutId = window.setTimeout(finish, OAUTH_POPUP_TIMEOUT_MS)

  oauthPopupFlowManager.register(popupName, finish)
  window.addEventListener('message', messageHandler)
}

export const oauthWithAihubmix = async (setKey) => {
  const authUrl = `https://console.inferera.com/token?lang=${await getLanguageCode()}&aff=SJyh`

  startPopupMessageOAuth({
    authUrl,
    popupName: 'oauth',
    matches: isAihubmixOAuthPayload,
    getKey: async (data) => {
      const callbackData = typeof data.data === 'object' && data.data !== null ? data.data : {}
      const { iv, encryptedData } = callbackData as { iv?: unknown; encryptedData?: unknown }
      if (typeof iv !== 'string' || typeof encryptedData !== 'string') {
        throw new Error('Invalid OAuth callback payload')
      }

      const secret = import.meta.env.RENDERER_VITE_AIHUBMIX_SECRET || ''
      const decryptedData = await ipcApi.request('aes.decrypt', { encryptedData, iv, secretKey: secret })
      const { api_keys } = JSON.parse(decryptedData)
      const key = api_keys?.[0]?.value
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error('No API key received')
      }
      return key
    },
    setKey,
    onError: (error) => {
      logger.error('[oauthWithAihubmix] error', error as Error)
      toast.error(i18n.t('settings.provider.oauth.error'))
    }
  })
}

export const oauthWithPPIO = async (setKey) => {
  const redirectUri = 'cherrystudio://'
  const authUrl = `https://ppio.com/oauth/authorize?invited_by=JYT9GD&client_id=${PPIO_CLIENT_ID}&scope=api%20openid&response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}`

  void openExternalWebsite(authUrl)

  if (!setKey) {
    logger.debug('[PPIO OAuth] No setKey callback provided, returning early')
    return
  }

  logger.debug('[PPIO OAuth] Setting up protocol listener')

  return new Promise<string>((resolve, reject) => {
    const removeListener = ipcApi.on('navigation.protocol_data', async (data) => {
      try {
        const url = new URL(data.url)
        const params = new URLSearchParams(url.search)
        const code = params.get('code')

        if (!code) {
          reject(new Error('No authorization code received'))
          return
        }

        if (!PPIO_APP_SECRET) {
          reject(
            new Error('PPIO_APP_SECRET not configured. Please set RENDERER_VITE_PPIO_APP_SECRET environment variable.')
          )
          return
        }
        const formData = new URLSearchParams({
          client_id: PPIO_CLIENT_ID,
          client_secret: PPIO_APP_SECRET,
          code: code,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri
        })
        const tokenResponse = await fetch('https://ppio.com/oauth/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: formData.toString()
        })

        if (!tokenResponse.ok) {
          const errorText = await tokenResponse.text()
          logger.error(`[PPIO OAuth] Token exchange failed: ${tokenResponse.status} ${errorText}`)
          throw new Error(`Failed to exchange code for token: ${tokenResponse.status} ${errorText}`)
        }

        const tokenData = await tokenResponse.json()
        const accessToken = tokenData.access_token

        if (accessToken) {
          setKey(accessToken)
          resolve(accessToken)
        } else {
          reject(new Error('No access token received'))
        }
      } catch (error) {
        logger.error('[PPIO OAuth] Error processing callback:', error as Error)
        reject(error)
      } finally {
        removeListener()
      }
    })
  })
}

export const oauthWith302AI = async (setKey) => {
  const authUrl = 'https://dash.302.ai/sso/login?app=cherry-ai.com&name=Cherry%20Studio'

  startPopupMessageOAuth({
    authUrl,
    popupName: 'oauth',
    matches: isNestedApiKeyOAuthPayload,
    getKey: (data) => data.data.apikey,
    setKey,
    onError: (error) => logger.error('[oauthWith302AI] error', error as Error)
  })
}

export const oauthWithAiOnly = async (setKey) => {
  const authUrl = `https://maas.aiionly.com/login?inviteCode=1755481173663DrZBBOC0&cherryCode=01`

  startPopupMessageOAuth({
    authUrl,
    popupName: 'login',
    matches: isSecretKeyOAuthPayload,
    getKey: (data) => data[0].secretKey,
    setKey,
    onError: (error) => logger.error('[oauthWithAiOnly] error', error as Error)
  })
}

export interface NewApiOAuthConfig {
  oauthServer: string
  apiHost?: string
  requestId?: string
}

export const CHERRYIN_API_KEY_URL = 'https://open.cherryin.ai/console/token'

/** CherryIN authorization and HTTP callback are handled in the main process. */
export const oauthWithCherryIn = async (
  setKey: (key: string) => void | Promise<void>,
  config: NewApiOAuthConfig
): Promise<string> => {
  const result = await ipcApi.request('cherryin.sign_in', {
    requestId: config.requestId ?? crypto.randomUUID(),
    oauthServer: config.oauthServer,
    apiHost: config.apiHost
  })
  if (result.apiKeys) await setKey(result.apiKeys)
  return result.apiKeys
}

const retiredCherryInOAuthKeys = new Set<string>()

export function clearRetiredCherryInOAuthKeys(): void {
  retiredCherryInOAuthKeys.clear()
}

export async function reauthorizeCherryIn(updateApiKeys: (keys: ApiKeyEntry[]) => Promise<void>): Promise<boolean> {
  let apiKeys: string
  try {
    apiKeys = await oauthWithCherryIn(() => undefined, { oauthServer: 'https://open.cherryin.ai' })
  } catch (error) {
    if (error instanceof IpcError && error.code === oauthErrorCodes.SIGN_IN_CANCELLED) return false
    throw error
  }

  const provisionedKeys = new Set(
    apiKeys
      .split(',')
      .map((key) => key.trim())
      .filter(Boolean)
  )
  if (!provisionedKeys.size) return false

  const path = `/providers/${SystemProviderIds.cherryin}/api-keys` as const
  const { keys } = (await dataApiService.get(path)) as { keys: ApiKeyEntry[] }
  const previousEnabledOAuthKeys = new Map(
    keys.filter(({ label, isEnabled }) => label === 'OAuth' && isEnabled).map((entry) => [entry.key, entry])
  )
  const retainedKeys = keys.filter(({ label, isEnabled }) => label !== 'OAuth' || !isEnabled)
  const hasEnabledReturnedManualKey = retainedKeys.some(({ key, isEnabled }) => isEnabled && provisionedKeys.has(key))
  for (const { key } of retainedKeys) provisionedKeys.delete(key)

  const remainingProvisionedKeys = Array.from(provisionedKeys).filter((key) => !retiredCherryInOAuthKeys.has(key))
  if (!remainingProvisionedKeys.length && !hasEnabledReturnedManualKey) return false

  const freshOAuthKeys = remainingProvisionedKeys.filter((key) => !previousEnabledOAuthKeys.has(key))
  const nextOAuthKeys = freshOAuthKeys.length > 0 ? freshOAuthKeys : remainingProvisionedKeys
  if (
    nextOAuthKeys.length === previousEnabledOAuthKeys.size &&
    nextOAuthKeys.every((key) => previousEnabledOAuthKeys.has(key))
  ) {
    return false
  }

  const nextKeys = [
    ...nextOAuthKeys.map(
      (key) => previousEnabledOAuthKeys.get(key) ?? { id: crypto.randomUUID(), key, label: 'OAuth', isEnabled: true }
    ),
    ...retainedKeys
  ]
  await updateApiKeys(nextKeys)

  const nextKeyValues = new Set(nextKeys.map(({ key }) => key))
  for (const key of previousEnabledOAuthKeys.keys()) {
    if (!nextKeyValues.has(key)) retiredCherryInOAuthKeys.add(key)
  }
  return true
}

export const oauthWithTokenDance = async (setKey) => {
  try {
    const apiKey = await ipcApi.request('oauth.tokendance.authorize_api_key')
    setKey(apiKey)
  } catch (error) {
    logger.error('[oauthWithTokenDance] error', error as Error)
    toast.error(i18n.t('settings.provider.oauth.error'))
  }
}

export const providerCharge = async (provider: string) => {
  const lang = await getLanguageCode()
  const chargeUrlMap = {
    silicon: {
      url: 'https://cloud.siliconflow.cn/expensebill'
    },
    aihubmix: {
      url: `https://console.inferera.com/topup?client_id=cherry_studio_oauth&lang=${lang}&aff=SJyh`
    },
    ppio: {
      url: 'https://ppio.com/user/register?invited_by=JYT9GD&utm_source=github_cherry-studio&redirect=/billing'
    },
    '302ai': {
      url: 'https://dash.302.ai/charge'
    },
    aionly: {
      url: `https://maas.aiionly.com/recharge`
    },
    tokendance: {
      url: 'https://tokendance.space/credits'
    }
  }

  const { url } = chargeUrlMap[provider]

  await openExternalWebsite(url)
}

export const providerBills = async (provider: string) => {
  const lang = await getLanguageCode()
  const billsUrlMap = {
    silicon: {
      url: 'https://cloud.siliconflow.cn/bills'
    },
    aihubmix: {
      url: `https://console.inferera.com/statistics?client_id=cherry_studio_oauth&lang=${lang}&aff=SJyh`
    },
    ppio: {
      url: 'https://ppio.com/user/register?invited_by=JYT9GD&utm_source=github_cherry-studio&redirect=/billing/billing-details'
    },
    '302ai': {
      url: 'https://dash.302.ai/charge'
    },
    aionly: {
      url: `https://maas.aiionly.com/billManagement`
    },
    tokendance: {
      url: 'https://tokendance.space/activity/requests'
    }
  }

  const { url } = billsUrlMap[provider]

  await openExternalWebsite(url)
}
