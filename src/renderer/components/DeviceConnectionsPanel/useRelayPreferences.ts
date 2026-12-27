import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useMultiplePreferences } from '@data/hooks/usePreference'
import { toast } from '@renderer/services/toast'

const RELAY_KEYS = {
  enabled: 'feature.remote_access.relay_enabled',
  mode: 'feature.remote_access.relay_mode',
  origin: 'feature.remote_access.relay_origin'
} as const
const PREFERENCE_OPTIONS = { optimistic: false }

export function useRelayPreferences() {
  const { t } = useTranslation()
  const [values, update] = useMultiplePreferences(RELAY_KEYS, PREFERENCE_OPTIONS)
  const [isSaving, setIsSaving] = useState(false)
  const save = useCallback(
    async (updates: Parameters<typeof update>[0]) => {
      setIsSaving(true)
      try {
        await update(updates)
        return true
      } catch {
        toast.error(t('common.save_failed'))
        return false
      } finally {
        setIsSaving(false)
      }
    },
    [t, update]
  )

  return useMemo(() => ({ values, save, isSaving }), [values, save, isSaving])
}

export type PairingPath = 'official' | 'lan' | 'relay'
