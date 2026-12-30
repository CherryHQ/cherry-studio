import { createFileRoute, useLocation } from '@tanstack/react-router'

import { SettingsContentColumn } from '@renderer/components/SettingsPrimitives'
import LocalModelsSection from '@renderer/pages/settings/DependenciesSettings/LocalModelsSection'

const LocalModelsSettings = () => {
  const hash = useLocation({ select: (location) => location.hash })
  return (
    <SettingsContentColumn
      width="wide"
      className="bg-transparent"
      contentProps={{ className: 'h-full' }}
      innerClassName="h-full">
      <LocalModelsSection key={hash} initialId={hash} initialCategory={hash ? 'audio' : 'llm'} />
    </SettingsContentColumn>
  )
}

export const Route = createFileRoute('/settings/local-models')({
  component: LocalModelsSettings
})
