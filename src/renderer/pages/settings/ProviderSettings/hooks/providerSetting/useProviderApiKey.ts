import { debounce } from 'es-toolkit/compat'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'

import { loggerService } from '@logger'
import { useProvider, useProviderApiKeys, useProviderMutations } from '@renderer/hooks/useProvider'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import { formatApiKeys, joinApiKeyString, splitApiKeyString } from '@renderer/utils/api'
import type { ApiKeyEntry } from '@shared/data/types/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { ApiKeysData } from './types'

const logger = loggerService.withContext('useProviderApiKey')

export interface ApiKeyValue {
  serverApiKey: string
  inputApiKey: string
  hasPendingSync: boolean
}

export interface ApiKeyState extends ApiKeyValue {
  setInputApiKey: (value: string) => void
  commitInputApiKeyNow: () => Promise<void>
}

function getEnabledApiKeyString(apiKeysData: ApiKeysData | undefined) {
  return joinApiKeyString(apiKeysData?.keys?.filter((item) => item.isEnabled).map((item) => item.key) ?? [])
}

export function parseProviderApiKeys(value: string) {
  const seenKeys = new Set<string>()

  return splitApiKeyString(formatApiKeys(value)).filter((key) => {
    if (seenKeys.has(key)) {
      return false
    }

    seenKeys.add(key)
    return true
  })
}

function toEnabledApiKeyString(value: string) {
  return joinApiKeyString(parseProviderApiKeys(value))
}

export function mergeProviderApiKeyEntries(
  value: string,
  existingKeys: readonly ApiKeyEntry[],
  providerId: string
): ApiKeyEntry[] {
  const nextEnabledKeys = parseProviderApiKeys(value)
  const existingEnabledKeys = existingKeys.filter((item) => item.isEnabled)
  const existingOAuthKeyValues = new Set(
    existingKeys.filter((item) => item.label === 'OAuth').map((item) => item.key.trim())
  )
  const reservedOAuthEntries = new Map<string, ApiKeyEntry>()
  if (providerId === SystemProviderIds.cherryin) {
    for (const key of nextEnabledKeys) {
      const entry = existingKeys.find((item) => item.key.trim() === key)
      if (entry) {
        reservedOAuthEntries.set(key, entry)
      }
    }
  }
  const usedEntryIds = new Set(Array.from(reservedOAuthEntries.values(), (entry) => entry.id))
  const nextEntries: ApiKeyEntry[] = []
  let enabledCursor = 0

  for (const key of nextEnabledKeys) {
    const matchedEntry =
      reservedOAuthEntries.get(key) ??
      existingKeys.find((item) => !usedEntryIds.has(item.id) && item.key.trim() === key)

    if (matchedEntry) {
      usedEntryIds.add(matchedEntry.id)
      nextEntries.push({ ...matchedEntry, key, isEnabled: true })
      continue
    }

    while (enabledCursor < existingEnabledKeys.length && usedEntryIds.has(existingEnabledKeys[enabledCursor].id)) {
      enabledCursor += 1
    }

    const reusableEnabledEntry = existingEnabledKeys[enabledCursor]
    if (reusableEnabledEntry) {
      usedEntryIds.add(reusableEnabledEntry.id)
      nextEntries.push(
        providerId === SystemProviderIds.cherryin &&
          reusableEnabledEntry.label === 'OAuth' &&
          !existingOAuthKeyValues.has(key)
          ? { id: reusableEnabledEntry.id, key, isEnabled: true }
          : { ...reusableEnabledEntry, key, isEnabled: true }
      )
      enabledCursor += 1
      continue
    }

    nextEntries.push({ id: uuidv4(), key, isEnabled: true })
  }

  const untouchedDisabledEntries = existingKeys.filter((item) => !item.isEnabled && !usedEntryIds.has(item.id))
  return [...nextEntries, ...untouchedDisabledEntries]
}

function createApiKeyValue(serverApiKey: string): ApiKeyValue {
  return {
    serverApiKey,
    inputApiKey: serverApiKey,
    hasPendingSync: false
  }
}

function isSameApiKeyValue(left: ApiKeyValue, right: ApiKeyValue) {
  return (
    left.serverApiKey === right.serverApiKey &&
    left.inputApiKey === right.inputApiKey &&
    left.hasPendingSync === right.hasPendingSync
  )
}

function syncApiKeyValueFromServer(value: ApiKeyValue, serverApiKey: string): ApiKeyValue {
  if (!value.hasPendingSync) {
    return createApiKeyValue(serverApiKey)
  }

  const normalizedInputApiKey = toEnabledApiKeyString(value.inputApiKey)
  if (normalizedInputApiKey === serverApiKey) {
    return createApiKeyValue(serverApiKey)
  }

  return {
    ...value,
    serverApiKey,
    hasPendingSync: true
  }
}

/** Owns API key input state for one authentication section and syncs it to provider settings. */
export function useProviderApiKey(providerId: string) {
  const { provider } = useProvider(providerId)
  const { data: apiKeysData } = useProviderApiKeys(providerId)
  const { updateApiKeys } = useProviderMutations(providerId)

  const serverApiKey = useMemo(() => getEnabledApiKeyString(apiKeysData), [apiKeysData])
  const [value, setValue] = useState<ApiKeyValue>(() => createApiKeyValue(serverApiKey))
  const previousProviderIdRef = useRef(providerId)
  const valueRef = useRef(value)
  const saveApiKeyRef = useRef<(value: string) => Promise<void>>(async () => undefined)

  const saveApiKey = useCallback(
    async (value: string) => {
      if (!provider) {
        return
      }
      if (parseProviderApiKeys(value).some((key) => [...key].some((character) => character.charCodeAt(0) > 0xff))) {
        throw new Error('API key contains characters unsupported by HTTP headers')
      }

      await updateApiKeys(mergeProviderApiKeyEntries(value, apiKeysData?.keys ?? [], providerId))
    },
    [apiKeysData, provider, providerId, updateApiKeys]
  )

  useEffect(() => {
    valueRef.current = value
  }, [value])

  useEffect(() => {
    saveApiKeyRef.current = saveApiKey
  }, [saveApiKey])

  const saveLater = useMemo(
    () =>
      debounce((nextValue: string) => {
        void saveApiKeyRef.current(nextValue).catch((error) => {
          logger.error('Failed to save API keys', error as Error)
          toast.error(i18n.t('settings.provider.api_key.save_failed'))
          setValue((current) => ({ ...current, hasPendingSync: true }))
        })
      }, 150),
    []
  )

  useEffect(() => {
    const providerChanged = previousProviderIdRef.current !== providerId
    previousProviderIdRef.current = providerId

    const nextValue = providerChanged
      ? createApiKeyValue(serverApiKey)
      : syncApiKeyValueFromServer(valueRef.current, serverApiKey)

    if (!nextValue.hasPendingSync) {
      saveLater.cancel()
    }

    setValue((previousValue) => (isSameApiKeyValue(previousValue, nextValue) ? previousValue : nextValue))
  }, [providerId, saveLater, serverApiKey])

  useEffect(() => () => saveLater.flush(), [saveLater])

  const setInputApiKey = useCallback(
    (nextInputApiKey: string) => {
      const normalizedInputApiKey = toEnabledApiKeyString(nextInputApiKey)
      const hasPendingSync = normalizedInputApiKey !== valueRef.current.serverApiKey

      setValue((previousValue) => {
        const nextValue = {
          ...previousValue,
          inputApiKey: nextInputApiKey,
          hasPendingSync
        }

        return isSameApiKeyValue(previousValue, nextValue) ? previousValue : nextValue
      })

      if (hasPendingSync) {
        saveLater(normalizedInputApiKey)
        return
      }

      saveLater.cancel()
    },
    [saveLater]
  )

  const commitInputApiKeyNow = useCallback(async () => {
    saveLater.cancel()

    const currentValue = valueRef.current
    const normalizedInputApiKey = toEnabledApiKeyString(currentValue.inputApiKey)
    if (normalizedInputApiKey === currentValue.serverApiKey) {
      return
    }

    try {
      await saveApiKeyRef.current(normalizedInputApiKey)
    } catch (error) {
      logger.error('Failed to save API keys', error as Error)
      toast.error(i18n.t('settings.provider.api_key.save_failed'))
      setValue((current) => ({ ...current, hasPendingSync: true }))
      throw error
    }
  }, [saveLater])

  return useMemo(
    () => ({
      ...value,
      setInputApiKey,
      commitInputApiKeyNow
    }),
    [commitInputApiKeyNow, setInputApiKey, value]
  )
}
