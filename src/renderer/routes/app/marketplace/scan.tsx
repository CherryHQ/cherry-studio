import { createFileRoute } from '@tanstack/react-router'

import { ExtensionsScanPage } from '@renderer/pages/extensions/ExtensionsScanPage'

export const Route = createFileRoute('/app/marketplace/scan')({
  component: ExtensionsScanPage
})
