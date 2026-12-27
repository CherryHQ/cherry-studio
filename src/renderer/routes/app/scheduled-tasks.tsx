import { createFileRoute } from '@tanstack/react-router'

import ScheduledTasksPage from '@renderer/pages/agents/ScheduledTasksPage'

export const Route = createFileRoute('/app/scheduled-tasks')({
  // `runId` focuses and highlights that run in its task's run list.
  validateSearch: (search: Record<string, unknown>): { taskId?: string; runId?: string; focusId?: string } => ({
    ...(typeof search.taskId === 'string' && search.taskId.trim() ? { taskId: search.taskId } : {}),
    ...(typeof search.focusId === 'string' && search.focusId ? { focusId: search.focusId } : {}),
    ...(typeof search.runId === 'string' && search.runId.trim() ? { runId: search.runId } : {})
  }),
  component: ScheduledTasksPage
})
