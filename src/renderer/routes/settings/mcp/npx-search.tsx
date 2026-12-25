import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/settings/mcp/npx-search')({
  beforeLoad: () => {
    throw redirect({ to: '/app/marketplace/mcp' })
  }
})
