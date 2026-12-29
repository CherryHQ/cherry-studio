import { useEffect, useRef } from 'react'

import { dataApiService } from '@data/DataApiService'
import type { DataApiDataChangeEffect, GetMethodApiPaths } from '@shared/data/api/types'

export interface UseDataChangeOptions {
  /** Concrete parameters for a template endpoint. Effects without a route claim still match. */
  routeParams?: Readonly<Record<string, string>>
}

function serializeRouteParams(routeParams: Readonly<Record<string, string>> | undefined): string {
  if (!routeParams) return ''
  return Object.entries(routeParams)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\0')
}

function filterMatchingEffects(
  effects: DataApiDataChangeEffect[],
  routeParams: Readonly<Record<string, string>> | undefined
): DataApiDataChangeEffect[] {
  if (!routeParams) return effects
  return effects.filter(
    (effect) =>
      !effect.routeParams || Object.entries(routeParams).every(([key, value]) => effect.routeParams?.[key] === value)
  )
}

/** Subscribe to typed DataApi read-model changes for the component lifetime, catching up after <Activity> hide/show. */
export function useDataChange(
  endpoints: GetMethodApiPaths | GetMethodApiPaths[],
  listener: (effects: DataApiDataChangeEffect[]) => void,
  options: UseDataChangeOptions = {}
): void {
  const listenerRef = useRef(listener)
  const routeParamsRef = useRef(options.routeParams)
  const suspendedRef = useRef<{ endpointsKey: string; routeParamsKey: string; seq: number } | null>(null)
  useEffect(() => {
    listenerRef.current = listener
    routeParamsRef.current = options.routeParams
  })

  const endpointsKey = Array.isArray(endpoints) ? endpoints.join('\0') : endpoints
  useEffect(() => {
    if (endpointsKey === '') {
      suspendedRef.current = null
      return
    }
    const endpointList = endpointsKey.split('\0') as GetMethodApiPaths[]
    const routeParamsKey = serializeRouteParams(routeParamsRef.current)
    const suspended = suspendedRef.current
    suspendedRef.current = null

    const unsubscribe = dataApiService.onDataChanged?.(endpointList, (effects) => {
      const matchingEffects = filterMatchingEffects(effects, routeParamsRef.current)
      if (matchingEffects.length > 0) listenerRef.current(matchingEffects)
    })

    if (suspended && suspended.endpointsKey === endpointsKey && suspended.routeParamsKey === routeParamsKey) {
      const missed = dataApiService.getMissedDataChanges?.(endpointList, suspended.seq) ?? []
      const matchingMissed = filterMatchingEffects(missed, routeParamsRef.current)
      if (matchingMissed.length > 0) listenerRef.current(matchingMissed)
    }

    return () => {
      unsubscribe?.()
      const seq = dataApiService.getDataChangeSeq?.()
      if (seq !== undefined) {
        suspendedRef.current = {
          endpointsKey,
          routeParamsKey: serializeRouteParams(routeParamsRef.current),
          seq
        }
      }
    }
  }, [endpointsKey])
}
