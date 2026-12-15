import { createFileRoute, redirect } from '@tanstack/react-router'
import * as z from 'zod'

const mcpSettingsSearchSchema = z.object({
  autoEnable: z.preprocess((value) => (value === true ? 'true' : value), z.literal('true').optional())
})

export const Route = createFileRoute('/settings/mcp/settings/$serverId')({
  validateSearch: (search) => mcpSettingsSearchSchema.parse(search),
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: '/app/marketplace/mcp/$serverId',
      params: { serverId: params.serverId },
      search
    })
  }
})
