import { createFileRoute, redirect } from '@tanstack/react-router'
import * as z from 'zod'

import MarketplacePage from '@renderer/pages/marketplace/MarketplacePage'

export const Route = createFileRoute('/app/marketplace/')({
  validateSearch: z.object({
    mcpView: z.enum(['curated', 'sources']).optional(),
    mcpProvider: z.enum(['bailian', 'modelscope']).optional(),
    source: z.string().optional(),
    type: z.enum(['all', 'skill', 'agent', 'mcp', 'plugin']).optional()
  }),
  beforeLoad: ({ search }) => {
    if (!search.type && !search.source && !search.mcpView && !search.mcpProvider) {
      throw redirect({ to: '/app/marketplace/skills', replace: true })
    }
  },
  component: MarketplacePage
})
