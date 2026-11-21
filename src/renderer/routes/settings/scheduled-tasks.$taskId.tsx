import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/settings/scheduled-tasks/$taskId')({
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- The notification query is unvalidated until its nonblank string check; redirect only the accepted value.
  validateSearch: (search: Record<string, unknown>): { notificationId?: string; runId?: string } => {
    const result: { notificationId?: string; runId?: string } = {}
    if (typeof search.notificationId === 'string' && search.notificationId.trim()) {
      result.notificationId = search.notificationId
    }
    if (typeof search.runId === 'string' && search.runId.trim()) {
      result.runId = search.runId
    }
    return result
  },
  beforeLoad: ({ params, search }) => {
    throw redirect({ to: '/app/scheduled-tasks', search: { taskId: params.taskId, ...search }, replace: true })
  }
})
