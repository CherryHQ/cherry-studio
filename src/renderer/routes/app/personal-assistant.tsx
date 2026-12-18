import { createFileRoute } from '@tanstack/react-router'

import PersonalAssistantPage from '@renderer/pages/personalAssistant/PersonalAssistantPage'

export const Route = createFileRoute('/app/personal-assistant')({
  validateSearch: (search: Record<string, unknown>): { workRef?: string } => {
    return typeof search.workRef === 'string' && search.workRef.trim() ? { workRef: search.workRef } : {}
  },
  component: PersonalAssistantPage
})
