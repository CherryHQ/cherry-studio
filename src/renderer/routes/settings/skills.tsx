import { createFileRoute, Outlet } from '@tanstack/react-router'

export const Route = createFileRoute('/settings/skills')({
  component: () => <Outlet />
})
