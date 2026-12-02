import { createFileRoute, redirect } from '@tanstack/react-router'

import { cacheService } from '@data/CacheService'
import { preferenceService } from '@data/PreferenceService'
import { settingsMenu } from '@renderer/components/settingsMenu'
import { DEFAULT_SETTINGS_PATH } from '@shared/data/types/settingsPath'

export const Route = createFileRoute('/settings/')({
  beforeLoad: async () => {
    if (await preferenceService.get('app.settings.remember_last_page')) {
      const lastPage = cacheService.getPersist('settings.last_visited_page')
      const section = settingsMenu.find(({ route }) => route === lastPage)
      if (section) throw redirect({ to: section.route })
    }
    throw redirect({ to: DEFAULT_SETTINGS_PATH })
  }
})
