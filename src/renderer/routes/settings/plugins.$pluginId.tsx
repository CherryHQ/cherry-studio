import { createFileRoute } from '@tanstack/react-router'

import { PluginSettingsDetail } from '@renderer/pages/settings/PluginsSettings/PluginSettingsDetail'

export const Route = createFileRoute('/settings/plugins/$pluginId')({
  component: PluginSettingsDetailRoute
})

function PluginSettingsDetailRoute() {
  const { pluginId } = Route.useParams()
  return <PluginSettingsDetail pluginId={pluginId} />
}
