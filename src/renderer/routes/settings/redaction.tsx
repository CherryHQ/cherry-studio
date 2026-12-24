import { createFileRoute } from '@tanstack/react-router'

import { RedactionSettings } from '@renderer/pages/settings/ToolSettings/RedactionSettings'

export const Route = createFileRoute('/settings/redaction')({
  component: RedactionSettings
})
