import { createFileRoute, Outlet } from '@tanstack/react-router'

import { CherryAgentSurfaceProvider } from '@renderer/pages/agents/CherryAgentSurfaceProvider'

export const Route = createFileRoute('/app')({
  component: () => (
    <CherryAgentSurfaceProvider>
      <Outlet />
    </CherryAgentSurfaceProvider>
  )
})
