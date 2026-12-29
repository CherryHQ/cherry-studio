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

interface HostPersistOperation {
  host: string
  promise: Promise<boolean>
  settled: Promise<void>
  /** Whether the operation's PATCH landed; set when it settles. */
  succeeded: boolean | undefined
  /**
   * Last persisted host before this operation, accounting for the
   * predecessor's outcome (its host when it succeeded, otherwise its own
   * fallback). Restoring a failed save's claim to this value never marks an
   * unpersisted host as saved.
   */
  fallbackHost: string | undefined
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
  // Latest queued Host persist. Each new persist chains onto the previous
  // one's settlement at enqueue time, so overlapping saves serialize instead
  // of racing on one captured in-flight promise. The latest operation is
  // retained after it settles so the next save still rebuilds from a fresh
  // row read instead of the (possibly not-yet-refreshed) provider prop.
  const latestHostPersistRef = useRef<HostPersistOperation | null>(null)
  const hostPersistPendingRef = useRef(false)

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

  // Enqueue a Host persist behind any previous one, registering synchronously
  // so later saves chain onto this one. A save with a predecessor (or a reset,
  // via forceFreshRead) waits for it to settle, then rebuilds its payload from
  // a fresh row read; if that read fails the save aborts instead of falling
  // back to the stale prop snapshot. Only the first save of a mount uses the
  // prop snapshot, which is server-fresh at mount.
  const enqueueHostPersist = useCallback(
    (trimmedApiHost: string, fallbackHost: string, options?: { forceFreshRead?: boolean }): HostPersistOperation => {
      const previous = latestHostPersistRef.current
      const operation: HostPersistOperation = {
        host: trimmedApiHost,
        promise: Promise.resolve(false),
        settled: Promise.resolve(),
        succeeded: undefined,
        fallbackHost
      }
      const run = async (): Promise<boolean> => {
        if (previous || options?.forceFreshRead) {
          if (previous) {
            await previous.settled
            operation.fallbackHost = previous.succeeded ? previous.host : (previous.fallbackHost ?? fallbackHost)
          }
          if (!provider) {
            throw new Error()
          }
          const fresh = await dataApiService.get(`/providers/${provider.id}`)
          if (!fresh) {
            throw new Error()
          }
          const snapshot = fresh.endpointConfigs
          await patchProvider({
            endpointConfigs: {
              ...snapshot,
              [primaryEndpoint]: { ...snapshot?.[primaryEndpoint], baseUrl: trimmedApiHost }
            }
          })
          return true
        }
        const configs = buildNextApiEndpointConfigs(trimmedApiHost)
        if (!configs) {
          throw new Error()
        }
        await patchProvider({ endpointConfigs: configs })
        return true
      }
      operation.promise = run()
      operation.settled = operation.promise.then(
        () => {
          operation.succeeded = true
        },
        () => {
          operation.succeeded = false
        }
      )
      void operation.settled.then(() => {
        if (latestHostPersistRef.current === operation) {
          hostPersistPendingRef.current = false
        }
      })
      latestHostPersistRef.current = operation
      hostPersistPendingRef.current = true
      return operation
    },
    [buildNextApiEndpointConfigs, patchProvider, primaryEndpoint, provider]
  )

  // Adopt a pending persist for the same host: await its outcome without
  // issuing a second mutation (and without retrying after its failure). A
  // rejection propagates so the adopting caller surfaces it (blur commit
  // logs and toasts through its catch; the debounced autosave logs) instead
  // of silently reporting failure when the owner was the silent autosave.
  const adoptPendingHostPersist = useCallback(async (trimmedApiHost: string): Promise<boolean | null> => {
    const pending = latestHostPersistRef.current
    if (!pending || pending.host !== trimmedApiHost || !hostPersistPendingRef.current) {
      return null
    }
    await pending.promise
    return true
  }, [])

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

      // Claim synchronously before enqueueing so overlapping saves with the
      // same value collapse onto one queued mutation (#27843/2).
      if (trimmedApiHost === lastPersistedApiHostRef.current) {
        return (await adoptPendingHostPersist(trimmedApiHost)) ?? true
      }
      const previousPersistedApiHost = lastPersistedApiHostRef.current
      lastPersistedApiHostRef.current = trimmedApiHost
      const operation = enqueueHostPersist(trimmedApiHost, previousPersistedApiHost)
      try {
        await operation.promise
      } catch (error) {
        if (lastPersistedApiHostRef.current === trimmedApiHost) {
          lastPersistedApiHostRef.current = operation.fallbackHost ?? previousPersistedApiHost
        }
        throw error
      }
      return true
    },
    [adoptPendingHostPersist, enqueueHostPersist, provider]
  )

  const debouncedPersistApiHost = useMemo(
    () =>
      debounce((nextApiHost: string) => {
        // The autosave owner has no caller to surface a rejection to: log it
        // instead of leaking an unhandled rejection. A blur adopting the
        // same persist still toasts through commitApiHost's catch.
        void persistApiHostDraft(nextApiHost).catch((error: unknown) => {
          logger.error('Failed to persist provider API host draft', { error })
        })
      }, 150),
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
        // Revert to the claimed host, not the provider prop: a valid host a
        // debounced autosave already claimed may still be in flight (or
        // queued) while the prop carries the previous host. Reverting to
        // the prop would make the autosave effect treat the revert as a new
        // edit and patch the stale host back over the claimed save.
        const claimedApiHost = lastPersistedApiHostRef.current
        if (!validateApiHost(trimmedApiHost)) {
          setApiHost(claimedApiHost)
          toast.error(t('settings.provider.api_host_no_valid'))
          return false
        }

        if (!isVertexProvider(provider) && !trimmedApiHost) {
          setApiHost(claimedApiHost)
          return false
        }

        if (trimmedApiHost !== trim(apiHost)) {
          setApiHost(trimmedApiHost)
        }

        // Same synchronous claim as the debounced path: a blur for the host
        // already claimed adopts the pending persist (success or failure)
        // instead of reporting success early or retrying after a failure.
        if (trimmedApiHost === lastPersistedApiHostRef.current) {
          return (await adoptPendingHostPersist(trimmedApiHost)) ?? true
        }

        const previousPersistedApiHost = lastPersistedApiHostRef.current
        lastPersistedApiHostRef.current = trimmedApiHost
        const operation = enqueueHostPersist(trimmedApiHost, previousPersistedApiHost)
        try {
          await operation.promise
        } catch (error) {
          if (lastPersistedApiHostRef.current === trimmedApiHost) {
            lastPersistedApiHostRef.current = operation.fallbackHost ?? previousPersistedApiHost
          }
          throw error
        }

        return true
      } catch (error) {
        logger.error('Failed to commit provider API host', { providerId: provider?.id, error })
        toast.error(getEndpointActionErrorMessage(error, t('settings.provider.save_failed')))
        return false
      }
    },
    [adoptPendingHostPersist, apiHost, debouncedPersistApiHost, enqueueHostPersist, provider, setApiHost, t]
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
        // Reset through the same queue as Host saves (with a forced fresh
        // read) so a still-in-flight autosave cannot land after the reset
        // and resurrect the superseded host, and a secondary endpoint saved
        // while the confirmation was open survives.
        const previousPersistedApiHost = lastPersistedApiHostRef.current
        lastPersistedApiHostRef.current = trim(defaultApiHost)
        setApiHost(defaultApiHost)
        const operation = enqueueHostPersist(trim(defaultApiHost), previousPersistedApiHost, {
          forceFreshRead: true
        })
        try {
          await operation.promise
        } catch (error) {
          if (lastPersistedApiHostRef.current === trim(defaultApiHost)) {
            lastPersistedApiHostRef.current = operation.fallbackHost ?? previousPersistedApiHost
          }
          logger.error('Failed to reset provider API host', { providerId: provider.id, error })
          throw new Error(getEndpointActionErrorMessage(error, t('settings.provider.save_failed')))
        }
      }
    })
  }, [apiHost, debouncedPersistApiHost, defaultApiHost, enqueueHostPersist, provider, setApiHost, t])

  return {
    commitApiHost,
    commitAnthropicApiHost,
    commitApiVersion,
    resetApiHost
  }
}
