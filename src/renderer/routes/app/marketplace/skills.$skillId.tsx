import { createFileRoute } from '@tanstack/react-router'
import * as z from 'zod'

import { SkillDetails } from '@renderer/pages/settings/SkillDetails/SkillDetails'

const skillDetailsSearchSchema = z.object({
  scope: z.enum(['all', 'marketplace', 'system', 'builtin']).optional()
})

export const Route = createFileRoute('/app/marketplace/skills/$skillId')({
  validateSearch: (search: Record<string, unknown>) => {
    const parsed = skillDetailsSearchSchema.safeParse(search)
    return parsed.success ? parsed.data : { scope: 'all' as const }
  },
  component: SkillDetailsRoute
})

function SkillDetailsRoute() {
  const { skillId } = Route.useParams()
  return <SkillDetails skillId={skillId} />
}
