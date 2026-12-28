import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { aiStreamAdmissionDetail, aiStreamAdmissionReason } from '@shared/ipc/errors/ai'

type Translate = (key: string) => string

export function notifyProviderDisabledError(error: unknown, t: Translate, fallbackModelId?: UniqueModelId): boolean {
  if (aiStreamAdmissionReason(error) !== aiStreamAdmissionReasons.PROVIDER_DISABLED) {
    return false
  }
  const detail = aiStreamAdmissionDetail(error)
  const rejectedModelId = detail?.modelId ?? fallbackModelId
  const selected = rejectedModelId && isUniqueModelId(rejectedModelId) ? parseUniqueModelId(rejectedModelId) : undefined
  const disabledProviderId = detail?.providerId ?? selected?.providerId
  toast.warning({
    title: t('error.provider_disabled'),
    description: selected?.modelId,
    action: {
      label: t('toast.error.configure'),
      onClick: () =>
        openSettingsTab(
          disabledProviderId ? `/settings/provider?id=${encodeURIComponent(disabledProviderId)}` : '/settings/provider'
        )
    }
  })
  return true
}
