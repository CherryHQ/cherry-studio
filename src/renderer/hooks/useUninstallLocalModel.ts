import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { removeLocalModel } from '@renderer/hooks/useLocalModel'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { LocalModelBundleId, LocalModelRemovalBlocker } from '@shared/data/presets/localModel'

const BLOCKER_KEYS: Record<LocalModelRemovalBlocker, string> = {
  knowledge_base: 'settings.dependencies.localModels.notice.inUse',
  recognition: 'settings.dependencies.localModels.notice.inUseByRecognition',
  translation: 'settings.dependencies.localModels.notice.inUseByTranslation',
  interpretation: 'settings.dependencies.localModels.notice.inUseByInterpretation',
  chat: 'settings.dependencies.localModels.notice.inUseByChat'
}

export function useUninstallLocalModel(id: LocalModelBundleId, name: string) {
  const { t } = useTranslation()
  const [removing, setRemoving] = useState(false)

  async function uninstall(options?: { speechRecognition?: boolean; beforeRemove?: () => Promise<unknown> }) {
    const confirmed = await popup.confirm({
      title: t('settings.dependencies.localModels.uninstallConfirm', { name }),
      content: options?.speechRecognition ? t('settings.voice.resources.remove_description') : undefined,
      okText: t('settings.dependencies.localModels.uninstall'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel')
    })
    if (!confirmed) return false
    setRemoving(true)
    try {
      await options?.beforeRemove?.()
      const result = await removeLocalModel(id)
      if (!result.removed) toast.error(t(BLOCKER_KEYS[result.reason]))
      return result.removed
    } catch {
      toast.error(t('settings.dependencies.localModels.notice.removeFailed'))
      return false
    } finally {
      setRemoving(false)
    }
  }

  return { removing, uninstall }
}
