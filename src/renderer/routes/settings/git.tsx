import { createFileRoute } from '@tanstack/react-router'

import GitSettings from '@renderer/pages/settings/GitSettings'

export const Route = createFileRoute('/settings/git')({
  component: GitSettings
})
