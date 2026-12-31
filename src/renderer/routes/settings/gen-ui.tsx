import { createFileRoute } from '@tanstack/react-router'

import { GenUiSettings } from '@renderer/pages/settings/GenUiSettings'

export const Route = createFileRoute('/settings/gen-ui')({
  component: GenUiSettings
})
