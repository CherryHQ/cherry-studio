import { createFileRoute } from '@tanstack/react-router'

import { AgentsSettings } from '@renderer/pages/extensions/agents/AgentsSettings'

export const Route = createFileRoute('/app/marketplace/agents')({
  component: AgentsSettings
})
