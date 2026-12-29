/**
 * Generic hook for reading and toggling pins of a given entity type.
 *
 * Main publishes pin effects after committed writes; mounted readers
 * conservatively refetch so every window observes the same pin order.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react'

import { useDataChange, useMutation, useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type { EntityType } from '@shared/data/types/entityType'

const logger = loggerService.withContext('usePins')

export interface UsePinsResult {
  /** Initial pin list load only. */
  isLoading: boolean
  /** Background revalidation state. */
  isRefreshing: boolean
  /** Any in-flight pin, unpin or reorder write. */
  isMutating: boolean
  /** Most recent read/write error, if any. */
  error: Error | undefined
  /** Pinned entity ids for this entityType, in API order. */
  pinnedIds: readonly string[]
  /** Lookup map from entityId to pin row id for reorder operations. */
  pinIdByEntityId: ReadonlyMap<string, string>
  /** Force-refresh the pin list. */
  refetch: () => Promise<unknown>
  /** Reorder a pinned entity relative to an anchor pin/position. */
  reorderPin: (entityId: string, anchor: OrderRequest) => Promise<void>
  /** Toggle pin state for a given entity id. Gated no-ops resolve (logged at debug); real write errors reject. */
  togglePin: (entityId: string) => Promise<void>
}

export interface UsePinsOptions {
  enabled?: boolean
}

export function usePins(entityType: EntityType, options: UsePinsOptions = {}): UsePinsResult {
  const enabled = options.enabled ?? true
  const {
    data: rawPins = [],
    isLoading,
    isRefreshing,
    error: queryError,
    refetch
  } = useQuery('/pins', { enabled, query: { entityType } })

  useDataChange(enabled ? '/pins' : [], () => void refetch())

  const {
    trigger: createPin,
    isLoading: isCreatingPin,
    error: createError
  } = useMutation('POST', '/pins', {
    refresh: ['/pins']
  })
  const {
    trigger: deletePin,
    isLoading: isDeletingPin,
    error: deleteError
  } = useMutation('DELETE', '/pins/:id', {
    refresh: ['/pins']
  })
  const reorderRefreshKeys = useMemo(
    () =>
      entityType === 'topic'
        ? (['/pins', '/topics'] as const)
        : entityType === 'session'
          ? (['/pins', '/agent-sessions'] as const)
          : (['/pins'] as const),
    [entityType]
  )
  const {
    trigger: reorderPinTrigger,
    isLoading: isReorderingPin,
    error: reorderError
  } = useMutation('PATCH', '/pins/:id/order', {
    refresh: [...reorderRefreshKeys]
  })
  const toggleInFlightRef = useRef(false)

  const pins = useMemo(
    () => (enabled ? rawPins.filter((pin) => pin.entityType === entityType) : []),
    [enabled, rawPins, entityType]
  )
  const pinnedIds = useMemo(() => pins.map((pin) => pin.entityId), [pins])
  const pinIdByEntityId = useMemo(() => new Map(pins.map((pin) => [pin.entityId, pin.id] as const)), [pins])
  const isMutating = isCreatingPin || isDeletingPin || isReorderingPin
  const error = queryError ?? createError ?? deleteError ?? reorderError

  useEffect(() => {
    if (enabled && queryError) {
      logger.error('Failed to read pins', queryError, { entityType })
    }
  }, [enabled, queryError, entityType])

  const stateRef = useRef({ enabled, isLoading, isRefreshing, isMutating })
  const pinsRef = useRef(pins)
  const pinIdByEntityIdRef = useRef(pinIdByEntityId)
  stateRef.current = { enabled, isLoading, isRefreshing, isMutating }
  pinsRef.current = pins
  pinIdByEntityIdRef.current = pinIdByEntityId

  const reorderPin = useCallback(
    async (entityId: string, anchor: OrderRequest) => {
      const pinId = pinIdByEntityIdRef.current.get(entityId)
      if (!stateRef.current.enabled || !pinId) return
      await reorderPinTrigger({ params: { id: pinId }, body: anchor })
    },
    [reorderPinTrigger]
  )

  const togglePin = useCallback(
    async (entityId: string) => {
      const state = stateRef.current
      if (!state.enabled || state.isLoading || state.isRefreshing || state.isMutating || toggleInFlightRef.current) {
        logger.debug('togglePin gated', {
          entityType,
          entityId,
          enabled: state.enabled,
          isLoading: state.isLoading,
          isRefreshing: state.isRefreshing,
          isMutating: state.isMutating,
          inFlight: toggleInFlightRef.current
        })
        return
      }

      toggleInFlightRef.current = true
      try {
        const existing = pinsRef.current.find((pin) => pin.entityId === entityId)
        if (existing) {
          await deletePin({ params: { id: existing.id } })
          return
        }

        await createPin({ body: { entityType, entityId } })
      } finally {
        toggleInFlightRef.current = false
      }
    },
    [createPin, deletePin, entityType]
  )

  return {
    isLoading,
    isRefreshing,
    isMutating,
    error,
    pinnedIds,
    pinIdByEntityId,
    refetch,
    reorderPin,
    togglePin
  }
}
