import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  agentSessionService,
  agentTaskService,
  conversationNavigationService,
  knowledgeBaseService,
  notificationRecordService,
  openNotificationInMainWindow,
  openRouteInMainWindow
} = vi.hoisted(() => ({
  agentSessionService: { getById: vi.fn() },
  agentTaskService: { getTaskById: vi.fn() },
  conversationNavigationService: { focusOrOpen: vi.fn() },
  knowledgeBaseService: { getById: vi.fn() },
  notificationRecordService: { getById: vi.fn(), markRead: vi.fn() },
  openNotificationInMainWindow: vi.fn(),
  openRouteInMainWindow: vi.fn()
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

  it('activates active agent session notifications directly via agentSessionService', async () => {
    notificationRecordService.getById.mockReturnValue({
      id: 'notif-1',
      eventKey: 'evt-1',
      target: {
        kind: 'conversation',
        conversationType: 'agent',
        conversationId: 'session-1',
        messageId: 'msg-1'
      }
    })
    agentSessionService.getById.mockReturnValue({ id: 'session-1', name: 'Active Session', deletedAt: null })

    await activateNotification('notif-1')

    expect(notificationRecordService.markRead).toHaveBeenCalledWith('notif-1')
    expect(conversationNavigationService.focusOrOpen).toHaveBeenCalledWith(
      { conversationType: 'agent', conversationId: 'session-1' },
      'Active Session',
      null,
      undefined,
      'msg-1'
    )
  })

  it('resolves historical assistant notification targets to unified agent sessions', async () => {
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

  it('rejects when the unified agent session is soft-deleted or missing', async () => {
    notificationRecordService.getById.mockReturnValue({
      id: 'notif-3',
      eventKey: 'evt-3',
      target: {
        kind: 'conversation',
        conversationType: 'assistant',
        conversationId: 'gone-1'
      }
    })
    agentSessionService.getById.mockReturnValue({ id: 'gone-1', name: 'Deleted', deletedAt: '2026-12-01T00:00:00Z' })

    await expect(activateNotification('notif-3')).rejects.toThrow('notification.center.target_unavailable')
    expect(conversationNavigationService.focusOrOpen).not.toHaveBeenCalled()

    agentSessionService.getById.mockImplementationOnce(() => {
      throw new Error('Missing session')
    })
    await expect(activateNotification('notif-3')).rejects.toThrow('notification.center.target_unavailable')
  })
})
