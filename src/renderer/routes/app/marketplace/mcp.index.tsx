import { createFileRoute } from '@tanstack/react-router'
import * as z from 'zod'

import { PluginsSettings } from '@renderer/pages/extensions/plugins/PluginsSettings'

const mcpServersSearchSchema = z.object({
  protocolInstallRequestId: z.uuid().optional()
})

export const Route = createFileRoute('/app/marketplace/mcp/')({
  validateSearch: (search) => mcpServersSearchSchema.parse(search),
  component: () => <PluginsSettings initialFilter="mcp" />
})
