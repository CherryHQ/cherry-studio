import { createFileRoute } from '@tanstack/react-router'

import PersonalAssistantPage from '@renderer/pages/personalAssistant/PersonalAssistantPage'
import { readWorkReferenceSearch } from '@renderer/pages/personalAssistant/projectRouteSearch'

export const Route = createFileRoute('/app/personal-assistant')({
  validateSearch: readWorkReferenceSearch,
  component: PersonalAssistantPage
})
