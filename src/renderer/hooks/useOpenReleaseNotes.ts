import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { useTabs } from '@renderer/hooks/tab'

export function useOpenReleaseNotes() {
  const { t } = useTranslation()
  const { openTab, replaceActiveRoute } = useTabs()

  return useCallback(() => {
    const url = '/app/release-notes'
    const options = { title: t('settings.about.releases.title') }
    if (!replaceActiveRoute(url, options)) openTab(url, options)
  }, [openTab, replaceActiveRoute, t])
}
