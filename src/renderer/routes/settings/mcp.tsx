import { createFileRoute, Outlet } from '@tanstack/react-router'

export const Route = createFileRoute('/settings/mcp')({
  component: () => <Outlet />
})
