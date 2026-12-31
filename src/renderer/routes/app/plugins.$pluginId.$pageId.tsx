import { createFileRoute } from '@tanstack/react-router'

import { PluginAppPage } from '@renderer/components/plugins/PluginAppPage'

export const Route = createFileRoute('/app/plugins/$pluginId/$pageId')({
  component: PluginSidebarAppPageRoute
})

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function PluginSidebarAppPageRoute() {
  const { pluginId, pageId } = Route.useParams()
  return <PluginAppPage pluginId={safeDecode(pluginId)} pageId={safeDecode(pageId)} />
}
