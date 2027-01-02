import { useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { WEB_SEARCH_PROVIDER_PRESET_MAP } from '@shared/data/presets/webSearchProviders'

export function useWebSearchFallbackNotice(): void {
  const { t } = useTranslation()
  const notices = useRef(new Set<string>())

  useIpcOn('web_search.fallback', ({ primaryProviderId, fallbackProviderId, capability }) => {
    const key = JSON.stringify([primaryProviderId, fallbackProviderId, capability])
    if (notices.current.has(key)) return
    notices.current.add(key)
    toast.warning({
      description: t('message.websearch.provider_fallback', {
        provider: WEB_SEARCH_PROVIDER_PRESET_MAP[primaryProviderId]?.name ?? primaryProviderId,
        fallbackProvider: WEB_SEARCH_PROVIDER_PRESET_MAP[fallbackProviderId]?.name ?? fallbackProviderId
      }),
      timeout: 8000
    })
  })
}
