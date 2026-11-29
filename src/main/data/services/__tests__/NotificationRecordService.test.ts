import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { notificationHandlers } from '@data/api/handlers/notifications'
import { notificationRecordTable } from '@data/db/schemas/notificationRecord'
import { notificationRecordService } from '@data/services/NotificationRecordService'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

const makeInput = (
  suffix: string,
  overrides: Partial<Parameters<typeof notificationRecordService.create>[0]> = {}
) => ({
  eventKey: `test:notification:${suffix}`,
  category: 'system' as const,
  kind: 'announcement',
  title: `Notification ${suffix}`,
  message: `Message ${suffix}`,
  createdAt: Date.now(),
  ...overrides
})

describe('NotificationRecordService', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
  })

  describe('markManyRead', () => {
    it('marks only the selected visible unread records read without dismissing or touching unselected rows', () => {
      const targetUnread = notificationRecordService.create(makeInput('unread-target'))!
      const alreadyRead = notificationRecordService.create(makeInput('already-read', { readAt: 1234 }))!
      const unselectedUnread = notificationRecordService.create(makeInput('unread-other'))!
      notifyDataApiDataChangeMock.mockClear()

      notificationRecordService.markManyRead([targetUnread.id, alreadyRead.id, targetUnread.id])

      const rows = dbh.db.select().from(notificationRecordTable).all()
      const byId = new Map(rows.map((row) => [row.id, row]))
      expect(byId.get(targetUnread.id)?.readAt).toEqual(expect.any(Number))
      expect(byId.get(targetUnread.id)?.dismissedAt).toBeNull()
      expect(byId.get(alreadyRead.id)?.readAt).toBe(1234)
      expect(byId.get(alreadyRead.id)?.dismissedAt).toBeNull()
      expect(byId.get(unselectedUnread.id)?.readAt).toBeNull()
      expect(byId.get(unselectedUnread.id)?.dismissedAt).toBeNull()
      expect(notificationRecordService.list({}).items).toHaveLength(3)
      expect(notificationRecordService.unreadCount()).toBe(1)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
    })

    it('skips dismissed or unknown ids and emits no change notification on no-op', () => {
      const dismissed = notificationRecordService.create(makeInput('dismissed'))!
      notificationRecordService.dismiss(dismissed.id)
      const read = notificationRecordService.create(makeInput('read', { readAt: 100 }))!
      notifyDataApiDataChangeMock.mockClear()

      notificationRecordService.markManyRead([])
      notificationRecordService.markManyRead([dismissed.id, read.id, '00000000-0000-4000-8000-000000000000'])

      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })
  })

  describe('dismissMany', () => {
    it('soft-dismisses selected records like single dismiss while keeping tombstones and unselected rows intact', () => {
      const first = notificationRecordService.create(makeInput('first'))!
      const second = notificationRecordService.create(makeInput('second'))!
      const untouched = notificationRecordService.create(makeInput('untouched'))!
      notifyDataApiDataChangeMock.mockClear()

      notificationRecordService.dismissMany([first.id, second.id])

      const [firstRow] = dbh.db
        .select()
        .from(notificationRecordTable)
        .where(eq(notificationRecordTable.id, first.id))
        .all()
      expect(firstRow.dismissedAt).toEqual(expect.any(Number))
      expect(notificationRecordService.getById(first.id)).toBeNull()
      expect(notificationRecordService.getById(second.id)).toBeNull()
      expect(notificationRecordService.list({}).items.map((item) => item.id)).toEqual([untouched.id])
      expect(notificationRecordService.unreadCount()).toBe(1)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)

      // Tombstone prevents re-inserting dismissed eventKeys.
      expect(notificationRecordService.create(makeInput('first'))).toBeNull()
    })

    it('processes batches exceeding 500 ids atomically across chunks', () => {
      const ids: string[] = []
      const now = Date.now()
      for (let i = 0; i < 550; i++) {
        ids.push(notificationRecordService.create(makeInput(`bulk-${i}`, { createdAt: now - i }))!.id)
      }
      const survivor = notificationRecordService.create(makeInput('survivor', { createdAt: now + 1 }))!
      notifyDataApiDataChangeMock.mockClear()

      notificationRecordService.dismissMany(ids)

      expect(notificationRecordService.list({}).items.map((item) => item.id)).toEqual([survivor.id])
      expect(notificationRecordService.unreadCount()).toBe(1)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('markAllRead', () => {
    it('clears the unread count while keeping all records visible and unarchived', () => {
      notificationRecordService.create(makeInput('one'))
      notificationRecordService.create(makeInput('two'))

      notificationRecordService.markAllRead()

      expect(notificationRecordService.unreadCount()).toBe(0)
      const items = notificationRecordService.list({}).items
      expect(items).toHaveLength(2)
      expect(items.every((item) => item.readAt !== null && item.dismissedAt === null)).toBe(true)
    })
  })

  describe('notificationHandlers batch routes', () => {
    it('executes /notifications/read-batch and /notifications/dismiss-batch against SQLite and validates input', async () => {
      const a = notificationRecordService.create(makeInput('handler-a'))!
      const b = notificationRecordService.create(makeInput('handler-b'))!

      await notificationHandlers['/notifications/read-batch'].POST({ body: { ids: [a.id] } })
      expect(notificationRecordService.getById(a.id)?.readAt).toEqual(expect.any(Number))
      expect(notificationRecordService.getById(b.id)?.readAt).toBeNull()
      expect(notificationRecordService.unreadCount()).toBe(1)

      await notificationHandlers['/notifications/dismiss-batch'].POST({ body: { ids: [a.id] } })
      expect(notificationRecordService.getById(a.id)).toBeNull()
      expect(notificationRecordService.list({}).items.map((item) => item.id)).toEqual([b.id])

      await expect(notificationHandlers['/notifications/read-batch'].POST({ body: { ids: [] } })).rejects.toThrow()
      await expect(
        notificationHandlers['/notifications/dismiss-batch'].POST({ body: { ids: ['not-a-uuid'] } })
      ).rejects.toThrow()
      await expect(
        notificationHandlers['/notifications/read-batch'].POST({
          body: { ids: [b.id], extra: true } as unknown as { ids: string[] }
        })
      ).rejects.toThrow()
    })
  })
})
