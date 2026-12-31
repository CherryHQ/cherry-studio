import { createFileRoute } from '@tanstack/react-router'
import * as z from 'zod'

import { SkillsSettings } from '@renderer/pages/extensions/skills/SkillsSettings'

const skillsIndexSearchSchema = z.object({
  scope: z.enum(['all', 'marketplace', 'system', 'builtin']).optional()
})

export const Route = createFileRoute('/app/marketplace/skills/')({
  validateSearch: (search: Record<string, unknown>) => {
    const parsed = skillsIndexSearchSchema.safeParse(search)
    return parsed.success ? parsed.data : { scope: 'all' as const }
  },
  component: SkillsSettings
})
