import { createFileRoute } from '@tanstack/react-router'

import { PluginsSettings } from '@renderer/pages/extensions/plugins/PluginsSettings'

export const Route = createFileRoute('/app/marketplace/plugins/')({
  component: PluginsSettings
})
