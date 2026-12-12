import { createFileRoute } from '@tanstack/react-router'
import * as z from 'zod'

import McpServersList from '@renderer/pages/settings/McpSettings/McpServersList'

const mcpServersSearchSchema = z.object({
  protocolInstallRequestId: z.uuid().optional()
})

export const Route = createFileRoute('/app/marketplace/mcp/')({
  validateSearch: (search) => mcpServersSearchSchema.parse(search),
  component: McpServersList
})
