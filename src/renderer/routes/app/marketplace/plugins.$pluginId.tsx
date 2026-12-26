import { createFileRoute } from '@tanstack/react-router'

import { PluginSettingsDetail } from '@renderer/pages/extensions/plugins/PluginSettingsDetail'

export const Route = createFileRoute('/app/marketplace/plugins/$pluginId')({
  component: PluginSettingsDetailRoute
})

function PluginSettingsDetailRoute() {
  const { pluginId } = Route.useParams()
  return <PluginSettingsDetail pluginId={pluginId} />
}
