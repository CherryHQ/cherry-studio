import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { preferenceService } from '@data/PreferenceService'
import { toast } from '@renderer/services/toast'
import type { UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'

export function useBackupDraft() {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<Partial<Record<keyof UnifiedPreferenceType, string | null>>>({})
  const [saving, setSaving] = useState(false)
  function change(key: keyof UnifiedPreferenceType, value: string | null) {
    setDraft((current) => ({ ...current, [key]: value }))
  }
  async function save() {
    setSaving(true)
    try {
      await preferenceService.setMultiple(draft as Partial<UnifiedPreferenceType>, { optimistic: false })
      setDraft({})
    } catch {
      toast.error(t('settings.vault.operationFailed'))
    } finally {
      setSaving(false)
    }
  }
  return { draft, change, save, saving, dirty: Object.keys(draft).length > 0 }
}
