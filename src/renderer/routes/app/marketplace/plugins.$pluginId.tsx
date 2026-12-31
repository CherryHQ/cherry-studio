import { createFileRoute, useParams } from '@tanstack/react-router'

import { PluginSettingsDetail } from '@renderer/pages/extensions/plugins/PluginSettingsDetail'

export const Route = createFileRoute('/app/marketplace/plugins/$pluginId')({
  component: PluginSettingsDetailRoute
})

function PluginSettingsDetailRoute() {
  const { pluginId } = Route.useParams()
  const { topicId } = useParams({ strict: false })
  return <PluginSettingsDetail pluginId={pluginId} topicId={topicId} />
}
