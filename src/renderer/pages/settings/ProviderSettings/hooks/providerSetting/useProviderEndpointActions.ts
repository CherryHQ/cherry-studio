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

interface UseProviderEndpointActionsParams {
  provider: Provider | undefined
  primaryEndpoint: string
  apiHost: string
  setApiHost: (value: string) => void
  providerApiHost: string
  providerAnthropicHost?: string
  anthropicApiHost: string
  setAnthropicApiHost: (value: string) => void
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
  apiVersion,
  defaultApiHost,
  patchProvider
}: UseProviderEndpointActionsParams) {
  const { t } = useTranslation()
  const lastPersistedApiHostRef = useRef(trim(providerApiHost))
  // Mutation for the most recent Host persist (debounced autosave or blur
  // commit). A blur that lands mid-flight adopts its outcome instead of
  // reporting success before it settles.
  const inflightApiHostPersistRef = useRef<Promise<unknown> | null>(null)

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

  // Rebuild a Host payload from a fresh row read when another Host save is
  // mid-flight. `provider` still holds the pre-edit snapshot until SWR
  // refreshes, so without this both payloads echo the same stale sibling
  // (e.g. autosave A racing blur B on a fresh seed both carry preset P) and
  // the second permanently pins it. Waiting for the earlier write to land
  // first turns the echo into the post-write sibling, which the write-time
  // delta already drops. Falls back to the prop snapshot when the row cannot
  // be read — no worse than today.
  const buildNextApiEndpointConfigsForHost = useCallback(
    async (baseUrl: string) => {
      const inFlight = inflightApiHostPersistRef.current
      if (!provider || !inFlight) {
        return buildNextApiEndpointConfigs(baseUrl)
      }
      try {
        await inFlight
      } catch {
        // The fresh read below still reflects the latest committed row.
      }
      const fresh = await dataApiService.get(`/providers/${provider.id}`).catch(() => null)
      const snapshot = fresh?.endpointConfigs ?? provider.endpointConfigs
      return {
        ...snapshot,
        [primaryEndpoint]: { ...snapshot?.[primaryEndpoint], baseUrl }
      }
    },
    [buildNextApiEndpointConfigs, primaryEndpoint, provider]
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

      const nextEndpointConfigs = await buildNextApiEndpointConfigsForHost(trimmedApiHost)
      if (!nextEndpointConfigs) {
        return false
      }

      // Claim the host synchronously before the awaited mutation so an
      // overlapping blur + debounce pair with the same value cannot both
      // persist a stale sibling snapshot (#27843/2). Revert on failure so a
      // retry can proceed.
      const previousPersistedApiHost = lastPersistedApiHostRef.current
      lastPersistedApiHostRef.current = trimmedApiHost
      const mutation = patchProvider({ endpointConfigs: nextEndpointConfigs })
      inflightApiHostPersistRef.current = mutation
      try {
        await mutation
      } catch (error) {
        if (lastPersistedApiHostRef.current === trimmedApiHost) {
          lastPersistedApiHostRef.current = previousPersistedApiHost
        }
        throw error
      } finally {
        if (inflightApiHostPersistRef.current === mutation) {
          inflightApiHostPersistRef.current = null
        }
      }
      return true
    },
    [buildNextApiEndpointConfigsForHost, patchProvider, provider]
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

        const nextEndpointConfigs = await buildNextApiEndpointConfigsForHost(trimmedApiHost)
        if (!nextEndpointConfigs) {
          return false
        }

        if (trimmedApiHost !== trim(apiHost)) {
          setApiHost(trimmedApiHost)
        }

        if (trimmedApiHost !== lastPersistedApiHostRef.current) {
          // Same synchronous claim as the debounced path: overlapping saves
          // with the same host collapse into one mutation (#27843/2).
          const previousPersistedApiHost = lastPersistedApiHostRef.current
          lastPersistedApiHostRef.current = trimmedApiHost
          const mutation = patchProvider({ endpointConfigs: nextEndpointConfigs })
          inflightApiHostPersistRef.current = mutation
          try {
            await mutation
          } catch (error) {
            if (lastPersistedApiHostRef.current === trimmedApiHost) {
              lastPersistedApiHostRef.current = previousPersistedApiHost
            }
            throw error
          } finally {
            if (inflightApiHostPersistRef.current === mutation) {
              inflightApiHostPersistRef.current = null
            }
          }
        } else if (inflightApiHostPersistRef.current) {
          // A Host persist for this value is already in flight (e.g. the
          // debounced autosave fired just before blur): adopt its outcome
          // instead of reporting success before it settles. The owner reports
          // the failure toast, so stay silent and return false here.
          try {
            await inflightApiHostPersistRef.current
          } catch {
            return false
          }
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
      buildNextApiEndpointConfigsForHost,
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

  const commitAnthropicApiHost = useCallback(
    async (explicitNext?: string): Promise<boolean> => {
      if (!provider) {
        return false
      }

      const rawHost = explicitNext !== undefined ? explicitNext : anthropicApiHost
      const trimmedHost = trim(rawHost)
      if (!validateApiHost(trimmedHost)) {
        setAnthropicApiHost(persistedAnthropicApiHost)
        toast.error(t('settings.provider.api_host_no_valid'))
        return false
      }

      try {
        if (trimmedHost) {
          const nextEndpointConfigs = {
            ...provider.endpointConfigs,
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
              ...provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
              baseUrl: trimmedHost
            }
          }
          await patchProvider({ endpointConfigs: nextEndpointConfigs })
          setAnthropicApiHost(trimmedHost)
          return true
        }

        const nextConfigs = { ...provider.endpointConfigs }
        delete nextConfigs[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
        await patchProvider({ endpointConfigs: nextConfigs })
        setAnthropicApiHost('')
        return true
      } catch (error) {
        logger.error('Failed to commit Anthropic API host', { providerId: provider?.id, error })
        toast.error(getEndpointActionErrorMessage(error, t('settings.provider.save_failed')))
        return false
      }
    },
    [anthropicApiHost, patchProvider, persistedAnthropicApiHost, provider, setAnthropicApiHost, t]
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
