import { createFileRoute, redirect } from '@tanstack/react-router'

export function redirectToMcpServers() {
  throw redirect({ to: '/app/marketplace/mcp' })
}

export const Route = createFileRoute('/settings/mcp/')({
  beforeLoad: redirectToMcpServers
})
