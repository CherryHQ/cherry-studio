import { createFileRoute } from '@tanstack/react-router'
import * as z from 'zod'

import LocalAgentsPage from '@renderer/pages/localAgents/LocalAgentsPage'
import { CodeCli } from '@shared/types/codeCli'

export const Route = createFileRoute('/settings/local-agents')({
  validateSearch: (search) =>
    z.object({ tool: z.enum(CodeCli).optional().catch(undefined), id: z.string().optional() }).parse(search),
  component: LocalAgentsPage
})
