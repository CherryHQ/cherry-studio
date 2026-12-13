import { createFileRoute, Outlet } from '@tanstack/react-router'

function PluginsLayout() {
  return <Outlet />
}

export const Route = createFileRoute('/settings/plugins')({
  component: PluginsLayout
})
