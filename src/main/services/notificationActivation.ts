import { application } from '@application'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { notificationRecordService } from '@data/services/NotificationRecordService'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import type { NotificationTarget } from '@shared/data/types/notification'
import type { ConversationNavigationTarget } from '@shared/types/navigation'

import { openNotificationInMainWindow, openRouteInMainWindow } from './mainWindowNavigation'

const logger = loggerService.withContext('notificationActivation')

function resolveConversationFallbackTitle(): string {
  return t('agent.session.new')
}

function resolveNotificationConversation(target: ConversationNavigationTarget): {
  conversationType: 'agent'
  conversationId: string
  name: string
} {
  const session = agentSessionService.getById(target.conversationId)
  if (session.deletedAt) throw new Error('Deleted conversation')
  return { conversationType: 'agent', conversationId: target.conversationId, name: session.name }
}

export async function activateNotification(id: string): Promise<void> {
  const record = notificationRecordService.getById(id)
  if (!record) throw new Error(t('notification.center.target_unavailable'))
  notificationRecordService.markRead(id)
  if (!record.target) return
  await activateNotificationTarget(record.target, { recordId: id, eventKey: record.eventKey })
}

/** Opens an OS notification target without requiring a notification-center record. */
export async function activateNotificationTarget(
  target: NotificationTarget | null | undefined,
  options: { recordId?: string; eventKey?: string } = {}
): Promise<void> {
  if (!target) {
    application.get('MainWindowService').showMainWindow()
    return
  }
  if (target.kind === 'conversation') {
    let resolved: ReturnType<typeof resolveNotificationConversation>
    try {
      resolved = resolveNotificationConversation(target)
    } catch {
      throw new Error(t('notification.center.target_unavailable'))
    }
    const conversation = { conversationType: resolved.conversationType, conversationId: resolved.conversationId }
    const title = resolved.name.trim() || resolveConversationFallbackTitle()
    await application
      .get('ConversationNavigationService')
      .focusOrOpen(conversation, title, null, undefined, target.messageId)
  } else if (target.kind === 'scheduled-task') {
    try {
      if (!agentTaskService.getTaskById(target.taskId)) throw new Error('Deleted task')
    } catch {
      throw new Error(t('notification.center.target_unavailable'))
    }
    let runId = target.runId
    if (!runId && options.eventKey?.startsWith('task-result:')) {
      // Older task notifications stored their run ID only in the deduplication key.
      try {
        const key: unknown = JSON.parse(options.eventKey.slice('task-result:'.length))
        if (Array.isArray(key) && key[0] === 'scheduled-task' && typeof key[1] === 'string') runId = key[1]
      } catch {
        // Legacy notifications without a valid run identity still open the task.
      }
    }
    const search = runId ? `?${new URLSearchParams({ runId })}` : ''
    openRouteInMainWindow(`/settings/scheduled-tasks/${encodeURIComponent(target.taskId)}${search}`)
  } else if (target.kind === 'settings') {
    openRouteInMainWindow(`/settings/${target.tab}`)
  } else if (target.kind === 'knowledge') {
    try {
      knowledgeBaseService.getById(target.baseId)
    } catch {
      throw new Error(t('notification.center.target_unavailable'))
    }
    openRouteInMainWindow(`/app/knowledge?baseId=${encodeURIComponent(target.baseId)}`)
  } else if (options.recordId) {
    openNotificationInMainWindow(options.recordId)
  } else if (target.kind === 'release') {
    openRouteInMainWindow('/settings/about')
  } else {
    application.get('MainWindowService').showMainWindow()
  }
}

export function resolveNotificationConversationName(
  target: ConversationNavigationTarget,
  fallback = resolveConversationFallbackTitle()
): string {
  try {
    const resolved = resolveNotificationConversation(target)
    return resolved.name.trim() || fallback
  } catch (error) {
    logger.warn('Failed to resolve conversation name for notification', { target, err: error })
    return fallback
  }
}
