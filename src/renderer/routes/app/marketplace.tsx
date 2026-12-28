import { createFileRoute } from '@tanstack/react-router'

import { ExtensionsLayout } from '@renderer/pages/extensions/ExtensionsLayout'

export const Route = createFileRoute('/app/marketplace')({
  component: ExtensionsLayout
})
