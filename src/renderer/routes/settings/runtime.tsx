import { createFileRoute } from '@tanstack/react-router'

import RuntimeSettings from '@renderer/pages/settings/RuntimeSettings/RuntimeSettings'

export const Route = createFileRoute('/settings/runtime')({
  component: RuntimeSettings
})
