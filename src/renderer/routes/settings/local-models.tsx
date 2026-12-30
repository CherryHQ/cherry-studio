import { createFileRoute, useLocation } from '@tanstack/react-router'

import LocalModelsSection from '@renderer/pages/settings/DependenciesSettings/LocalModelsSection'

const LocalModelsSettings = () => {
  const hash = useLocation({ select: (location) => location.hash })
  return <LocalModelsSection key={hash} initialId={hash} initialCategory={hash ? 'audio' : undefined} />
}

export const Route = createFileRoute('/settings/local-models')({
  component: LocalModelsSettings
})
