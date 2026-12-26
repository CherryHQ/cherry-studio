import { debounce, trim } from 'es-toolkit/compat'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { toast } from '@renderer/services/toast'
import { validateApiHost } from '@renderer/utils/api'
import { ErrorCode, isDataApiError, isSerializedDataApiError, toDataApiError } from '@shared/data/api/errors'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isVertexProvider } from '@shared/utils/provider'

import type { PatchProvider } from './types'

const logger = loggerService.withContext('ProviderSettings:EndpointActions')

function getEndpointActionErrorMessage(error: unknown, fallback: string): string {
  if (isDataApiError(error) || isSerializedDataApiError(error)) {
    const dataError = toDataApiError(error)
    switch (dataError.code) {
      case ErrorCode.VALIDATION_ERROR:
      case ErrorCode.UNAUTHORIZED:
      case ErrorCode.PERMISSION_DENIED:
      case ErrorCode.NOT_FOUND:
      case ErrorCode.CONFLICT:
      case ErrorCode.SERVICE_UNAVAILABLE:
      case ErrorCode.TIMEOUT:
        return dataError.message
      default:
        return fallback
    }
  }

  if (error instanceof Error && error.message.trim()) {
    return `${fallback}: ${error.message}`
  }

  return fallback
}

function readPersistedAnthropicHost(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') {
    return undefined
  }
  if ('endpointConfigs' in result) {
    const { endpointConfigs } = result as Pick<Provider, 'endpointConfigs'>
    return trim(endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl ?? '')
  }
  return 'id' in result ? '' : undefined
}

interface UseProviderEndpointActionsParams {
  provider: Provider | undefined
  primaryEndpoint: string
  apiHost: string
  setApiHost: (value: string) => void
  providerApiHost: string
  providerAnthropicHost?: string
  anthropicApiHost: string
  setAnthropicApiHost: (value: string) => void
  syncAnthropicApiHost?: (value: string, expectedRevision?: number) => void
  getAnthropicApiHostRevision?: () => number
  apiVersion: string
  /** Registry factory-default host for the primary endpoint; '' when none. */
  defaultApiHost: string
  patchProvider: PatchProvider
}

/** Persists endpoint drafts through the provider data API. */
export function useProviderEndpointActions({
  provider,
  primaryEndpoint,
  apiHost,
  setApiHost,
  providerApiHost,
  providerAnthropicHost,
  anthropicApiHost,
  setAnthropicApiHost,
  syncAnthropicApiHost,
  getAnthropicApiHostRevision,
  apiVersion,
  defaultApiHost,
  patchProvider
}: UseProviderEndpointActionsParams) {
  const { t } = useTranslation()
  const lastPersistedApiHostRef = useRef(trim(providerApiHost))

  useEffect(() => {
    lastPersistedApiHostRef.current = trim(providerApiHost)
  }, [providerApiHost])

  const buildNextApiEndpointConfigs = useCallback(
    (baseUrl: string) => {
      if (!provider) {
        return undefined
      }

      return {
        ...provider.endpointConfigs,
        [primaryEndpoint]: { ...provider.endpointConfigs?.[primaryEndpoint], baseUrl }
      }
    },
    [primaryEndpoint, provider]
  )

  const persistApiHostDraft = useCallback(
    async (nextApiHost: string) => {
      if (!provider) {
        return false
      }

      const trimmedApiHost = trim(nextApiHost)
      if (!validateApiHost(trimmedApiHost)) {
        return false
      }

      if (!isVertexProvider(provider) && !trimmedApiHost) {
        return false
      }

      const nextEndpointConfigs = buildNextApiEndpointConfigs(trimmedApiHost)
      if (!nextEndpointConfigs) {
        return false
      }

      await patchProvider({ endpointConfigs: nextEndpointConfigs })
      lastPersistedApiHostRef.current = trimmedApiHost
      return true
    },
    [buildNextApiEndpointConfigs, patchProvider, provider]
  )

  const debouncedPersistApiHost = useMemo(
    () => debounce((nextApiHost: string) => void persistApiHostDraft(nextApiHost), 150),
    [persistApiHostDraft]
  )

  useEffect(() => {
    if (!provider) {
      return
    }

    const trimmedApiHost = trim(apiHost)
    if (!validateApiHost(trimmedApiHost)) {
      debouncedPersistApiHost.cancel()
      return
    }

    if (!isVertexProvider(provider) && !trimmedApiHost) {
      debouncedPersistApiHost.cancel()
      return
    }

    if (trimmedApiHost === lastPersistedApiHostRef.current) {
      debouncedPersistApiHost.cancel()
      return
    }

    debouncedPersistApiHost(apiHost)

    return () => debouncedPersistApiHost.cancel()
  }, [apiHost, debouncedPersistApiHost, provider])

  useEffect(() => () => debouncedPersistApiHost.cancel(), [debouncedPersistApiHost])

  const commitApiHost = useCallback(
    async (explicitNext?: string): Promise<boolean> => {
      try {
        if (!provider) {
          return false
        }

        debouncedPersistApiHost.cancel()

        const raw = explicitNext !== undefined ? explicitNext : apiHost
        const trimmedApiHost = trim(raw)
        if (!validateApiHost(trimmedApiHost)) {
          setApiHost(providerApiHost)
          toast.error(t('settings.provider.api_host_no_valid'))
          return false
        }

        if (!isVertexProvider(provider) && !trimmedApiHost) {
          setApiHost(providerApiHost)
          return false
        }

        const nextEndpointConfigs = buildNextApiEndpointConfigs(trimmedApiHost)
        if (!nextEndpointConfigs) {
          return false
        }

        if (trimmedApiHost !== trim(apiHost)) {
          setApiHost(trimmedApiHost)
        }

        if (trimmedApiHost !== lastPersistedApiHostRef.current) {
          await patchProvider({ endpointConfigs: nextEndpointConfigs })
          lastPersistedApiHostRef.current = trimmedApiHost
        }

        return true
      } catch (error) {
        logger.error('Failed to commit provider API host', { providerId: provider?.id, error })
        toast.error(getEndpointActionErrorMessage(error, t('settings.provider.save_failed')))
        return false
      }
    },
    [
      apiHost,
      buildNextApiEndpointConfigs,
      debouncedPersistApiHost,
      patchProvider,
      provider,
      providerApiHost,
      setApiHost,
      t
    ]
  )

  const persistedAnthropicApiHost =
    providerAnthropicHost ?? provider?.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl ?? ''

  const lastPersistedAnthropicApiHostRef = useRef(trim(persistedAnthropicApiHost))

  const latestProviderRef = useRef(provider)
  const anthropicQueueRef = useRef<{ tail: Promise<boolean> | null; sequence: number }>({ tail: null, sequence: 0 })

  useEffect(() => {
    latestProviderRef.current = provider
  }, [provider])

  useEffect(() => {
    anthropicQueueRef.current = { tail: null, sequence: 0 }
  }, [provider?.id])

  useEffect(() => {
    lastPersistedAnthropicApiHostRef.current = trim(persistedAnthropicApiHost)
  }, [provider?.id, persistedAnthropicApiHost])

  const commitAnthropicApiHost = useCallback(
    async (explicitNext?: string): Promise<boolean> => {
      if (!provider) {
        return false
      }

      const commitRevision = getAnthropicApiHostRevision?.()
      const trimmedHost = trim(explicitNext ?? anthropicApiHost)
      const queue = anthropicQueueRef.current
      const sequence = ++queue.sequence
      const isCurrentProvider = () =>
        queue === anthropicQueueRef.current && latestProviderRef.current?.id === provider.id
      const isCurrentDraft = () =>
        sequence === queue.sequence &&
        (commitRevision === undefined || getAnthropicApiHostRevision?.() === commitRevision)
      const syncDraft = (value: string) => {
        if (!isCurrentDraft()) {
          return false
        }
        if (syncAnthropicApiHost) {
          syncAnthropicApiHost(value, commitRevision)
        } else {
          setAnthropicApiHost(value)
        }
        return true
      }

      const executeCommit = async () => {
        if (!isCurrentProvider()) {
          return false
        }

        const previous = lastPersistedAnthropicApiHostRef.current
        if (!validateApiHost(trimmedHost)) {
          if (syncDraft(previous)) {
            toast.error(t('settings.provider.api_host_no_valid'))
          }
          return false
        }

        if (trimmedHost === previous) {
          syncDraft(trimmedHost)
          return false
        }

        const endpoint = ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        const endpointConfigs = { ...latestProviderRef.current?.endpointConfigs }
        if (trimmedHost) {
          endpointConfigs[endpoint] = { ...endpointConfigs[endpoint], baseUrl: trimmedHost }
        } else {
          delete endpointConfigs[endpoint]
        }

        try {
          const updated = await patchProvider({ endpointConfigs })
          if (!isCurrentProvider()) {
            return false
          }
          if (updated && typeof updated === 'object' && 'id' in updated && updated.id === provider.id) {
            latestProviderRef.current = updated as Provider
          }
          // Removing an override can restore a preset even when the provider prop doesn't change.
          const persistedHost = readPersistedAnthropicHost(updated) ?? trimmedHost
          lastPersistedAnthropicApiHostRef.current = persistedHost
          syncDraft(persistedHost)
          return persistedHost !== previous
        } catch (error) {
          logger.error('Failed to commit Anthropic API host', { providerId: provider.id, error })
          toast.error(getEndpointActionErrorMessage(error, t('settings.provider.save_failed')))
          return false
        }
      }

      // Compare each blur against the completed write ahead of it, including a reversal to the original host.
      const commit = queue.tail ? queue.tail.then(executeCommit, executeCommit) : executeCommit()
      queue.tail = commit
      try {
        return await commit
      } finally {
        if (queue.tail === commit) {
          queue.tail = null
        }
      }
    },
    [
      anthropicApiHost,
      getAnthropicApiHostRevision,
      patchProvider,
      provider,
      setAnthropicApiHost,
      syncAnthropicApiHost,
      t
    ]
  )

  const commitApiVersion = useCallback(async (): Promise<boolean> => {
    if (!provider) {
      return false
    }

    try {
      await patchProvider({
        providerSettings: {
          ...provider.settings,
          apiVersion
        }
      })
      return true
    } catch (error) {
      logger.error('Failed to commit API version', { providerId: provider.id, error })
      toast.error(getEndpointActionErrorMessage(error, t('settings.provider.save_failed')))
      return false
    }
  }, [apiVersion, patchProvider, provider, t])

  const resetApiHost = useCallback(async (): Promise<boolean> => {
    if (!provider || !defaultApiHost || apiHost === defaultApiHost) {
      return false
    }

    return ConfirmActionPopup.show({
      title: t('common.reset'),
      content: t('settings.provider.api.url.reset_confirm'),
      okText: t('common.reset'),
      cancelText: t('common.cancel'),
      danger: true,
      action: async () => {
        debouncedPersistApiHost.cancel()
        const fresh = await dataApiService.get(`/providers/${provider.id}`).catch((error: unknown) => {
          throw new Error(getEndpointActionErrorMessage(error, t('settings.provider.save_failed')))
        })
        if (!fresh) {
          throw new Error(getEndpointActionErrorMessage(undefined, t('settings.provider.save_failed')))
        }
        const nextEndpointConfigs = {
          ...fresh.endpointConfigs,
          [primaryEndpoint]: {
            ...fresh.endpointConfigs?.[primaryEndpoint],
            baseUrl: defaultApiHost
          }
        }

        const previousPersistedApiHost = lastPersistedApiHostRef.current
        lastPersistedApiHostRef.current = trim(defaultApiHost)
        setApiHost(defaultApiHost)
        try {
          await patchProvider({ endpointConfigs: nextEndpointConfigs })
        } catch (error) {
          lastPersistedApiHostRef.current = previousPersistedApiHost
          logger.error('Failed to reset provider API host', { providerId: provider.id, error })
          throw new Error(getEndpointActionErrorMessage(error, t('settings.provider.save_failed')))
        }
      }
    })
  }, [apiHost, debouncedPersistApiHost, defaultApiHost, patchProvider, primaryEndpoint, provider, setApiHost, t])

  return {
    commitApiHost,
    commitAnthropicApiHost,
    commitApiVersion,
    resetApiHost
  }
}
