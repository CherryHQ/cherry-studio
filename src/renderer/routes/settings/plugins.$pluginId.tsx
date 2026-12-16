import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/settings/plugins/$pluginId')({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: '/app/marketplace/plugins/$pluginId',
      params: { pluginId: params.pluginId }
    })
  }
})
