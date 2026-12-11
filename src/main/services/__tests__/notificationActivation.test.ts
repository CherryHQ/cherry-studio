import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  agentSessionService,
  agentTaskService,
  conversationNavigationService,
  knowledgeBaseService,
  notificationRecordService,
  openNotificationInMainWindow,
  openRouteInMainWindow,
  topicService
} = vi.hoisted(() => ({
  agentSessionService: { getById: vi.fn() },
  agentTaskService: { getTaskById: vi.fn() },
  conversationNavigationService: { focusOrOpen: vi.fn() },
  knowledgeBaseService: { getById: vi.fn() },
  notificationRecordService: { getById: vi.fn(), markRead: vi.fn() },
  openNotificationInMainWindow: vi.fn(),
  openRouteInMainWindow: vi.fn(),
  topicService: { getById: vi.fn() }
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'ConversationNavigationService') return conversationNavigationService
      throw new Error(`Unexpected service ${name}`)
    }
  }
}))
vi.mock('@data/services/AgentSessionService', () => ({ agentSessionService }))
vi.mock('@data/services/AgentTaskService', () => ({ agentTaskService }))
vi.mock('@data/services/KnowledgeBaseService', () => ({ knowledgeBaseService }))
vi.mock('@data/services/NotificationRecordService', () => ({ notificationRecordService }))
vi.mock('@data/services/TopicService', () => ({ topicService }))
vi.mock('@main/i18n', () => ({
  t: (key: string) => key
}))
vi.mock('../mainWindowNavigation', () => ({
  openNotificationInMainWindow,
  openRouteInMainWindow
}))

import { activateNotification, resolveNotificationConversationName } from '../notificationActivation'

describe('notificationActivation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    conversationNavigationService.focusOrOpen.mockResolvedValue(undefined)
  })

  it('activates active legacy chat notifications via topicService', async () => {
    notificationRecordService.getById.mockReturnValue({
      id: 'notif-1',
      eventKey: 'evt-1',
      target: {
        kind: 'conversation',
        conversationType: 'assistant',
        conversationId: 'topic-1',
        messageId: 'msg-1'
      }
    })
    topicService.getById.mockReturnValue({ id: 'topic-1', name: 'Active Topic', deletedAt: null })

    await activateNotification('notif-1')

    expect(notificationRecordService.markRead).toHaveBeenCalledWith('notif-1')
    expect(conversationNavigationService.focusOrOpen).toHaveBeenCalledWith(
      { conversationType: 'assistant', conversationId: 'topic-1' },
      'Active Topic',
      null,
      undefined,
      'msg-1'
    )
  })

  it('falls back to migrated unified agent sessions when historical chat topic is missing or deleted', async () => {
    notificationRecordService.getById.mockReturnValue({
      id: 'notif-2',
      eventKey: 'evt-2',
      target: {
        kind: 'conversation',
        conversationType: 'assistant',
        conversationId: 'migrated-topic-1',
        messageId: 'msg-2'
      }
    })
    topicService.getById.mockImplementation(() => {
      throw new Error('Not found')
    })
    agentSessionService.getById.mockReturnValue({ id: 'migrated-topic-1', name: 'Migrated Session', deletedAt: null })

    await activateNotification('notif-2')

    expect(conversationNavigationService.focusOrOpen).toHaveBeenCalledWith(
      { conversationType: 'agent', conversationId: 'migrated-topic-1' },
      'Migrated Session',
      null,
      undefined,
      'msg-2'
    )
    expect(
      resolveNotificationConversationName({
        conversationType: 'assistant',
        conversationId: 'migrated-topic-1'
      })
    ).toBe('Migrated Session')
  })

  it('does not fall back to agent sessions when legacy topic is explicitly soft-deleted', async () => {
    notificationRecordService.getById.mockReturnValue({
      id: 'notif-soft-deleted',
      eventKey: 'evt-soft-deleted',
      target: {
        kind: 'conversation',
        conversationType: 'assistant',
        conversationId: 'soft-deleted-1'
      }
    })
    topicService.getById.mockReturnValue({
      id: 'soft-deleted-1',
      name: 'Trashed Topic',
      deletedAt: '2026-12-01T00:00:00Z'
    })
    agentSessionService.getById.mockReturnValue({ id: 'soft-deleted-1', name: 'Migrated Session', deletedAt: null })

    await expect(activateNotification('notif-soft-deleted')).rejects.toThrow('notification.center.target_unavailable')
    expect(agentSessionService.getById).not.toHaveBeenCalled()
    expect(conversationNavigationService.focusOrOpen).not.toHaveBeenCalled()
  })

  it('rejects when both legacy topic and unified agent session are missing or deleted', async () => {
    notificationRecordService.getById.mockReturnValue({
      id: 'notif-3',
      eventKey: 'evt-3',
      target: {
        kind: 'conversation',
        conversationType: 'assistant',
        conversationId: 'gone-1'
      }
    })
    topicService.getById.mockImplementation(() => {
      throw new Error('Missing topic')
    })
    agentSessionService.getById.mockReturnValue({ id: 'gone-1', name: 'Deleted', deletedAt: '2026-12-01T00:00:00Z' })

    await expect(activateNotification('notif-3')).rejects.toThrow('notification.center.target_unavailable')
    expect(conversationNavigationService.focusOrOpen).not.toHaveBeenCalled()
  })
})
