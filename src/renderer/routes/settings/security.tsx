import { createFileRoute } from '@tanstack/react-router'

import SecuritySettings from '@renderer/pages/settings/SecuritySettings/SecuritySettings'

export const Route = createFileRoute('/settings/security')({ component: SecuritySettings })
