import { createFileRoute, Outlet } from '@tanstack/react-router'

import { CherryAgentClientProvider } from '@renderer/pages/agents/CherryAgentClientProvider'

export const Route = createFileRoute('/app')({
  component: () => (
    <CherryAgentClientProvider>
      <Outlet />
    </CherryAgentClientProvider>
  )
})
