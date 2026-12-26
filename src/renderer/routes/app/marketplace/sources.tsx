import { createFileRoute } from '@tanstack/react-router'

import { ExtensionsSourcesPage } from '@renderer/pages/extensions/ExtensionsSourcesPage'

export const Route = createFileRoute('/app/marketplace/sources')({
  component: ExtensionsSourcesPage
})
