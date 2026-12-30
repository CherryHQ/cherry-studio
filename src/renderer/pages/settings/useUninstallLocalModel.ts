import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { removeLocalModel } from '@renderer/hooks/useLocalModel'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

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
      const { removed } = await removeLocalModel(id)
      if (!removed) toast.error(t('settings.dependencies.localModels.notice.inUse'))
      return removed
    } catch {
      toast.error(t('settings.dependencies.localModels.notice.removeFailed'))
      return false
    } finally {
      setRemoving(false)
    }
  }

  return { removing, uninstall }
}
