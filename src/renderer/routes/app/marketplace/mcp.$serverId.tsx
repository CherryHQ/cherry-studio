import { createFileRoute } from '@tanstack/react-router'
import * as z from 'zod'

import McpSettings from '@renderer/pages/settings/McpSettings/McpSettings'

const mcpSettingsSearchSchema = z.object({
  autoEnable: z.preprocess((value) => (value === true ? 'true' : value), z.literal('true').optional())
})

export const Route = createFileRoute('/app/marketplace/mcp/$serverId')({
  validateSearch: (search) => mcpSettingsSearchSchema.parse(search),
  component: McpSettingsRoute
})

function McpSettingsRoute() {
  const { serverId } = Route.useParams()
  return <McpSettings serverId={serverId} />
}
