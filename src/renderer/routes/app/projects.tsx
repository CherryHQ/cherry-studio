import { createFileRoute } from '@tanstack/react-router'

import { readProjectsSearch } from '@renderer/pages/personalAssistant/projectRouteSearch'
import ProjectsPage from '@renderer/pages/personalAssistant/ProjectsPage'

export const Route = createFileRoute('/app/projects')({
  validateSearch: readProjectsSearch,
  component: ProjectsPage
})
