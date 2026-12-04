import { createFileRoute } from '@tanstack/react-router'

import { PluginAppPage } from '@renderer/components/plugins/PluginAppPage'
import { CherryAgentHostProvider } from '@renderer/pages/agents/CherryAgentHostProvider'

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
  return (
    <CherryAgentHostProvider>
      <PluginAppPage pluginId={safeDecode(pluginId)} pageId={safeDecode(pageId)} />
    </CherryAgentHostProvider>
  )
}
