import { createFileRoute, redirect } from '@tanstack/react-router'
import * as z from 'zod'

const skillDetailsSearchSchema = z.object({
  scope: z.enum(['all', 'marketplace', 'system', 'builtin']).optional()
})

export const Route = createFileRoute('/settings/skills/$skillId')({
  validateSearch: (search: Record<string, unknown>) => {
    const parsed = skillDetailsSearchSchema.safeParse(search)
    return parsed.success ? parsed.data : { scope: 'all' as const }
  },
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: '/app/marketplace/skills/$skillId',
      params: { skillId: params.skillId },
      search
    })
  }
})
