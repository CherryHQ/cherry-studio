import type { TFunction } from 'i18next'

import { cacheService } from '@data/CacheService'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY } from '@shared/ai/agentSessionBackgroundTasks'

export const archiveBackgroundTasksPopup = {
  /**
   * Asks before archiving conversations that still run background tasks: archiving stops them, and
   * restoring the conversations does not restart them. Resolves true at once when none run.
   */
  async confirm(sessionIds: readonly string[], t: TFunction): Promise<boolean> {
    const tasks = sessionIds.flatMap((sessionId) =>
      (cacheService.getShared(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(sessionId)) ?? []).map((task) => ({
        key: `${sessionId}:${task.id}`,
        description: task.description
      }))
    )
    if (tasks.length === 0) return true
    return ConfirmActionPopup.show({
      title: t('agent.session.archive.background_tasks.title'),
      content: (
        <>
          <p>{t('agent.session.archive.background_tasks.content')}</p>
          <ul className="mt-1 list-disc! pl-5">
            {tasks.map((task) => (
              <li key={task.key}>{task.description}</li>
            ))}
          </ul>
        </>
      ),
      okText: t('common.archive'),
      cancelText: t('common.cancel'),
      danger: true,
      action: () => undefined
    })
  }
}
