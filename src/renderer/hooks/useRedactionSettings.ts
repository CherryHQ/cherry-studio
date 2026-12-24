import { useTranslation } from 'react-i18next'

import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type {
  RedactionCustomRule,
  RedactionFailureMode,
  RedactionRetentionDays,
  RedactionSettings
} from '@shared/data/types/redaction'
import type { InputFor } from '@shared/ipc/types'

function requestUpdate(change: InputFor<'redaction.update_settings'>) {
  return ipcApi.request('redaction.update_settings', change)
}

export function useRedactionSettings() {
  const { t } = useTranslation()
  const [preferences] = usePreference('feature.redaction.settings')
  const { data: entries, refetch } = useQuery('/redaction/entries', { enabled: loadEntries })
  useDataChange(loadEntries ? '/redaction/entries' : [], () => void refetch())
  const settings: RedactionSettings = {
    ...preferences,
    customRules: entries?.customRules ?? [],
    whitelist: entries?.whitelist ?? []
  }

  // Subscribe to committed preferences and send only the user's edit, never a stale window snapshot.
  const updateSettings = async (change: InputFor<'redaction.update_settings'>) => {
    try {
      await requestUpdate(change)
    } catch {
      toast.error(t('common.save_failed'))
    }
  }

  return {
    settings,
    setEnabled: (value: boolean) => updateSettings({ action: 'enabled', value }),
    setLayerEnabled: (layer: keyof RedactionSettings['layers'], enabled: boolean) =>
      updateSettings({ action: 'setLayer', layer, enabled }),
    // The entry dialog handles rejected saves so it can keep the draft open for retry.
    addCustomRule: (rule: Omit<RedactionCustomRule, 'id'>) => requestUpdate({ action: 'addRule', rule }),
    addWhitelistItem: (value: string, note?: string) => requestUpdate({ action: 'addWhitelistItem', value, note }),
    toggleCustomRule: (id: string, enabled: boolean) => updateSettings({ action: 'toggleRule', id, enabled }),
    removeCustomRule: (id: string) => updateSettings({ action: 'removeRule', id }),
    removeWhitelistItem: (id: string) => updateSettings({ action: 'removeWhitelistItem', id }),
    setExemptLocalModels: (value: boolean) => updateSettings({ action: 'exemptLocalModels', value }),
    setExemptProviderIds: (ids: string[]) => {
      const previous = new Set(settings.exemptProviderIds)
      const next = new Set(ids)
      for (const providerId of new Set([...previous, ...next])) {
        const exempt = next.has(providerId)
        if (previous.has(providerId) !== exempt) {
          void updateSettings({ action: 'setProviderExemption', providerId, exempt })
        }
      }
    },
    setFailureMode: (value: RedactionFailureMode) => updateSettings({ action: 'failureMode', value }),
    setRetentionDays: (value: RedactionRetentionDays) => updateSettings({ action: 'retentionDays', value }),
    clearLogs: async () => (await ipcApi.request('redaction.clear_logs')).deletedCount
  }
}
