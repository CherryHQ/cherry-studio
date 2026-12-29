import { createFileRoute } from '@tanstack/react-router'

import { DeviceConnectionsPanel } from '@renderer/components/DeviceConnectionsPanel'

export const Route = createFileRoute('/settings/device-connections')({
  component: DeviceConnectionsPanel
})
