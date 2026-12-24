import { useCallback } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { ipcApi } from '@renderer/ipc'
import {
  DEFAULT_REDACTION_SETTINGS,
  type RedactionCustomRule,
  type RedactionFailureMode,
  type RedactionRetentionDays,
  type RedactionSettings
} from '@shared/data/types/redaction'

export function useRedactionSettings() {
  const [rawSettings, setRawSettings] = usePreference('feature.redaction.settings', { optimistic: true })
  const settings: RedactionSettings = rawSettings ?? DEFAULT_REDACTION_SETTINGS

  const updateSettings = useCallback(
    async (updater: (current: RedactionSettings) => RedactionSettings) => {
      await setRawSettings(updater(settings))
    },
    [setRawSettings, settings]
  )

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      await updateSettings((current) => ({ ...current, enabled }))
    },
    [updateSettings]
  )

  const setLayerEnabled = useCallback(
    async (layer: keyof RedactionSettings['layers'], enabled: boolean) => {
      await updateSettings((current) => ({
        ...current,
        layers: { ...current.layers, [layer]: enabled }
      }))
    },
    [updateSettings]
  )

  const addCustomRule = useCallback(
    async (rule: Omit<RedactionCustomRule, 'id'>) => {
      const nextRule: RedactionCustomRule = {
        ...rule,
        id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      }
      await updateSettings((current) => ({
        ...current,
        customRules: [...current.customRules, nextRule]
      }))
    },
    [updateSettings]
  )

  const toggleCustomRule = useCallback(
    async (id: string, enabled: boolean) => {
      await updateSettings((current) => ({
        ...current,
        customRules: current.customRules.map((rule) => (rule.id === id ? { ...rule, enabled } : rule))
      }))
    },
    [updateSettings]
  )

  const removeCustomRule = useCallback(
    async (id: string) => {
      await updateSettings((current) => ({
        ...current,
        customRules: current.customRules.filter((rule) => rule.id !== id)
      }))
    },
    [updateSettings]
  )

  const addWhitelistItem = useCallback(
    async (value: string, note?: string) => {
      const trimmed = value.trim()
      if (!trimmed) return
      await updateSettings((current) => {
        if (current.whitelist.some((item) => item.value === trimmed)) return current
        return {
          ...current,
          whitelist: [
            ...current.whitelist,
            {
              id: `wl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              value: trimmed,
              ...(note?.trim() ? { note: note.trim() } : {}),
              createdAt: Date.now()
            }
          ]
        }
      })
    },
    [updateSettings]
  )

  const removeWhitelistItem = useCallback(
    async (id: string) => {
      await updateSettings((current) => ({
        ...current,
        whitelist: current.whitelist.filter((item) => item.id !== id)
      }))
    },
    [updateSettings]
  )

  const setExemptLocalModels = useCallback(
    async (exemptLocalModels: boolean) => {
      await updateSettings((current) => ({ ...current, exemptLocalModels }))
    },
    [updateSettings]
  )

  const toggleExemptProvider = useCallback(
    async (providerId: string, exempt: boolean) => {
      await updateSettings((current) => {
        const nextIds = exempt
          ? [...new Set([...current.exemptProviderIds, providerId])]
          : current.exemptProviderIds.filter((id) => id !== providerId)
        return { ...current, exemptProviderIds: nextIds }
      })
    },
    [updateSettings]
  )

  const setFailureMode = useCallback(
    async (failureMode: RedactionFailureMode) => {
      await updateSettings((current) => ({ ...current, failureMode }))
    },
    [updateSettings]
  )

  const setRetentionDays = useCallback(
    async (retentionDays: RedactionRetentionDays) => {
      await updateSettings((current) => ({ ...current, retentionDays }))
    },
    [updateSettings]
  )

  const clearLogs = useCallback(async () => {
    const result = await ipcApi.request('redaction.clear_logs')
    return result.deletedCount
  }, [])

  return {
    settings,
    setEnabled,
    setLayerEnabled,
    addCustomRule,
    toggleCustomRule,
    removeCustomRule,
    addWhitelistItem,
    removeWhitelistItem,
    setExemptLocalModels,
    toggleExemptProvider,
    setFailureMode,
    setRetentionDays,
    clearLogs
  }
}
