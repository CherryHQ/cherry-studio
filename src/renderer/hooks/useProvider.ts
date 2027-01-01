import { isUndefined, omitBy } from 'es-toolkit/compat'
import { useCallback } from 'react'
import type { SWRConfiguration } from 'swr'

import { useMutation, useQuery } from '@data/hooks/useDataApi'
import { useDataChange } from '@data/hooks/useDataChange'
import { loggerService } from '@logger'
import { getProviderDisplayName } from '@renderer/utils/naming'
import type {
  CreateProviderDto,
  ListProvidersQuery,
  ProviderPresetField,
  UpdateApiKeyDto,
  UpdateProviderDto
} from '@shared/data/api/schemas/providers'
import type { ConcreteApiPaths } from '@shared/data/api/types'
import type { ApiKeyEntry, AuthConfig, Provider } from '@shared/data/types/provider'

const EMPTY_PROVIDERS: Provider[] = []
const logger = loggerService.withContext('useProviders')

function getErrorType(error: unknown) {
  return error instanceof Error ? error.name : typeof error
}

/**
 * All SWR cache keys that must revalidate after any mutation to a provider:
 * - `/providers` — the list
 * - `/providers/${id}` — the entity (useProvider)
 * - `/providers/${id}/*` — all sub-resources (api-keys, auth-config, …)
 *
 * Concrete paths are only needed here for SWR refresh arrays — queries and mutations
 * use schema template paths directly, so no `as ConcreteApiPaths` casts are needed there.
 */
function providerRefreshPaths(providerId: string): ConcreteApiPaths[] {
  return ['/providers', `/providers/${providerId}`, `/providers/${providerId}/*`]
}

// ─── Layer 1: List + Create ────────────────────────────────────────────
export function useProviders(
  query?: ListProvidersQuery,
  options?: { enabled?: boolean; swrOptions?: SWRConfiguration }
) {
  const filtered = query ? (omitBy(query, isUndefined) as ListProvidersQuery) : undefined
  const hasQuery = filtered && Object.keys(filtered).length > 0
  const queryOptions =
    hasQuery || options?.enabled === false || options?.swrOptions
      ? {
          ...(hasQuery && { query: filtered }),
          ...(options?.enabled === false && { enabled: false }),
          ...(options?.swrOptions && { swrOptions: options.swrOptions })
        }
      : undefined

  const { data, isLoading, error, refetch } = useQuery('/providers', queryOptions)
  useDataChange(options?.enabled === false ? [] : '/providers', () => void refetch())

  const {
    trigger: createTrigger,
    isLoading: isCreating,
    error: createError
  } = useMutation('POST', '/providers', {
    refresh: ['/providers']
  })

  const createProvider = useCallback(
    async (dto: CreateProviderDto) => {
      try {
        return await createTrigger({ body: dto })
      } catch (error) {
        logger.error('Failed to create provider', { providerId: dto.providerId, error })
        throw error
      }
    },
    [createTrigger]
  )

  const providers = data ?? EMPTY_PROVIDERS

  return {
    providers,
    hasLoaded: data !== undefined,
    isLoading,
    error,
    createProvider,
    isCreating,
    createError,
    refetch
  }
}

// ─── Layer 2: Single read + write + delete ────────────────────────────
export function useProviderById(providerId: string | null | undefined) {
  const resolvedProviderId = providerId ?? ''
  const { data, isLoading, error, refetch } = useQuery('/providers/:providerId', {
    params: { providerId: resolvedProviderId },
    enabled: !!providerId,
    swrOptions: { keepPreviousData: false }
  })
  useDataChange(providerId ? '/providers/:providerId' : [], (effects) => {
    if (effects.some((effect) => !effect.entityIds || effect.entityIds.includes(resolvedProviderId))) void refetch()
  })
  return { provider: data, isLoading, error, refetch }
}

export function useProvider(providerId: string | null | undefined) {
  const resolvedProviderId = providerId ?? ''
  const query = useProviderById(providerId)

  const mutations = useProviderMutations(resolvedProviderId)

  return { ...query, ...mutations }
}

// ─── Layer 3: Pure mutations ──────────────────────────────────────────
export function useProviderMutations(providerId: string) {
  // P0: all mutations refresh list + entity + all sub-paths — no manual invalidate needed.
  const refresh = providerRefreshPaths(providerId)

  const {
    trigger: patchTrigger,
    isLoading: isUpdating,
    error: updateError
  } = useMutation('PATCH', '/providers/:providerId', {
    // Endpoint/default changes alter registry-projected model controls.
    refresh: [...refresh, '/models', '/models/*']
  })

  const {
    trigger: deleteTrigger,
    isLoading: isDeleting,
    error: deleteError
  } = useMutation('DELETE', '/providers/:providerId', { refresh: [...refresh, '/models', '/models/*'] })

  // addApiKey/deleteApiKey use template paths so body/response types are schema-inferred.
  const {
    trigger: addApiKeyTrigger,
    isLoading: isAddingApiKey,
    error: addApiKeyError
  } = useMutation('POST', '/providers/:providerId/api-keys', { refresh })

  const {
    trigger: deleteApiKeyTrigger,
    isLoading: isDeletingApiKey,
    error: deleteApiKeyError
  } = useMutation('DELETE', '/providers/:providerId/api-keys/:keyId', { refresh })

  const {
    trigger: updateApiKeyTrigger,
    isLoading: isUpdatingApiKey,
    error: updateApiKeyError
  } = useMutation('PATCH', '/providers/:providerId/api-keys/:keyId', { refresh })

  const { trigger: replaceApiKeysTrigger } = useMutation('PUT', '/providers/:providerId/api-keys', { refresh })

  const updateProvider = useCallback(
    async (updates: UpdateProviderDto) => {
      try {
        return await patchTrigger({ params: { providerId }, body: updates })
      } catch (error) {
        logger.error('Failed to update provider', { providerId, error })
        throw error
      }
    },
    [patchTrigger, providerId]
  )

  const deleteProvider = useCallback(async () => {
    try {
      return await deleteTrigger({ params: { providerId } })
    } catch (error) {
      logger.error('Failed to delete provider', { providerId, error })
      throw error
    }
  }, [deleteTrigger, providerId])

  const enableProvider = useCallback(() => updateProvider({ isEnabled: true }), [updateProvider])

  const updateAuthConfig = useCallback(
    async (authConfig: AuthConfig, clearAuthCredentials?: boolean) => {
      try {
        await patchTrigger({
          params: { providerId },
          body: { authConfig, ...(clearAuthCredentials && { clearAuthCredentials }) }
        })
      } catch (error) {
        logger.error('Failed to update auth config', { providerId, error })
        throw error
      }
    },
    [patchTrigger, providerId]
  )

  const addApiKey = useCallback(
    async (key: string, label?: string) => {
      try {
        await addApiKeyTrigger({ params: { providerId }, body: { key, label } })
      } catch (error) {
        logger.error('Failed to add API key', { providerId, errorType: getErrorType(error) })
        throw error
      }
    },
    [addApiKeyTrigger, providerId]
  )

  const deleteApiKey = useCallback(
    async (keyId: string) => {
      try {
        await deleteApiKeyTrigger({ params: { providerId, keyId } })
      } catch (error) {
        logger.error('Failed to delete API key', { providerId, keyId, error })
        throw error
      }
    },
    [deleteApiKeyTrigger, providerId]
  )

  const updateApiKeys = useCallback(
    async (apiKeys: ApiKeyEntry[]) => {
      try {
        await replaceApiKeysTrigger({ params: { providerId }, body: { keys: apiKeys } })
      } catch (error) {
        logger.error('Failed to update API keys', { providerId, errorType: getErrorType(error) })
        throw error
      }
    },
    [providerId, replaceApiKeysTrigger]
  )

  const updateApiKey = useCallback(
    async (keyId: string, updates: UpdateApiKeyDto) => {
      try {
        await updateApiKeyTrigger({ params: { providerId, keyId }, body: updates })
      } catch (error) {
        logger.error('Failed to update API key', { providerId, keyId, errorType: getErrorType(error) })
        throw error
      }
    },
    [providerId, updateApiKeyTrigger]
  )

  return {
    updateProvider,
    isUpdating,
    updateError,
    deleteProvider,
    isDeleting,
    deleteError,
    enableProvider,
    updateAuthConfig,
    addApiKey,
    isAddingApiKey,
    addApiKeyError,
    deleteApiKey,
    isDeletingApiKey,
    deleteApiKeyError,
    updateApiKeys,
    updateApiKey,
    isUpdatingApiKey,
    updateApiKeyError
  }
}

// ─── Typed query helpers ─────────────────────────────────────────────
export function useProviderAuthConfig(providerId: string) {
  const result = useQuery('/providers/:providerId/auth-config', {
    params: { providerId },
    enabled: !!providerId
  })
  return { ...result, data: result.data }
}

export function useProviderApiKeys(providerId: string) {
  return useQuery('/providers/:providerId/api-keys', { params: { providerId } })
}

/** Read a sparse projection of the provider's effective registry preset. */
export function useProviderPreset(providerId: string | null | undefined, fields: readonly ProviderPresetField[]) {
  const query = useQuery('/providers/:providerId/preset', {
    params: { providerId: providerId ?? '' },
    query: { fields: [...fields] },
    enabled: !!providerId
  })
  useDataChange('/providers/:providerId/preset', () => void query.refetch())
  return query
}

export { getProviderDisplayName }

/**
 * Hook variant of {@link getProviderDisplayName} for callers that have a
 * single provider id. For batch rendering (e.g. a dropdown of N providers),
 * use `useProviders()` + `getProviderDisplayName` to avoid hook-in-loop.
 */
export function useProviderDisplayName(providerId: string | undefined): string {
  const { data, error } = useQuery('/providers/:providerId', {
    params: { providerId: providerId ?? '' },
    enabled: !!providerId,
    swrOptions: { keepPreviousData: false }
  })
  // SWR keeps the last successful data beside a failed revalidation, so a provider deleted in
  // settings (404) would keep showing its old name; an errored read means no provider to name.
  if (error) return ''
  return getProviderDisplayName(data)
}

// ─── Dynamic ID operations (for context menus, URL schema handlers) ──
export function useProviderActions() {
  // Template paths: providerId is supplied per-call via params, so one hook
  // instance handles any provider ID without needing concrete-path rebinding.
  const { trigger: updateTrigger } = useMutation('PATCH', '/providers/:providerId', {
    // args is always present — callers always supply params.providerId
    refresh: ({ args }) => providerRefreshPaths(args!.params.providerId)
  })

  const { trigger: deleteTrigger } = useMutation('DELETE', '/providers/:providerId', {
    // args is always present — callers always supply params.providerId
    refresh: ({ args }) => [...providerRefreshPaths(args!.params.providerId), '/models', '/models/*']
  })

  const updateProviderById = useCallback(
    async (providerId: string, updates: UpdateProviderDto) => {
      try {
        return await updateTrigger({ params: { providerId }, body: updates })
      } catch (error) {
        logger.error('Failed to update provider', { providerId, error })
        throw error
      }
    },
    [updateTrigger]
  )

  const deleteProviderById = useCallback(
    async (providerId: string) => {
      try {
        return await deleteTrigger({ params: { providerId } })
      } catch (error) {
        logger.error('Failed to delete provider', { providerId, error })
        throw error
      }
    },
    [deleteTrigger]
  )

  return { updateProviderById, deleteProviderById }
}
