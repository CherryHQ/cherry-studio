import { createFileRoute, Navigate, redirect } from '@tanstack/react-router'

import { preferenceService } from '@data/PreferenceService'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import { DEFAULT_SETTINGS_PATH } from '@shared/data/types/settingsPath'

function SettingsIndex() {
  const minimal = useMinimalMode()
  return minimal?.enabled ? null : <Navigate to={DEFAULT_SETTINGS_PATH} replace />
}

export const Route = createFileRoute('/settings/')({
  beforeLoad: () => {
    if (preferenceService.getCachedValue('ui.mode') !== 'minimal') {
      throw redirect({ to: DEFAULT_SETTINGS_PATH })
    }
  },
  component: SettingsIndex
})
