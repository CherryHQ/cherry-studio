import { createFileRoute } from '@tanstack/react-router'

import { PluginsSettings } from '@renderer/pages/settings/PluginsSettings/PluginsSettings'

export const Route = createFileRoute('/app/marketplace/plugins/')({
  component: PluginsSettings
})
