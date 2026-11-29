import { and, count, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { appStateTable } from '@data/db/schemas/appState'
import { notificationRecordTable as table } from '@data/db/schemas/notificationRecord'
import type { DbOrTx } from '@data/db/types'
import {
  ListNotificationsQuerySchema,
  type ListNotificationsQuery,
  type NotificationPage
} from '@shared/data/api/schemas/notifications'
import type { NotificationRecord, NotificationTarget } from '@shared/data/types/notification'
import type { ConversationNavigationTarget } from '@shared/types/navigation'

import { asNumericKey, decodeListCursor, encodeCursor, keysetOrdering } from './utils/keysetCursor'

export type CreateNotificationRecordInput = Pick<
  NotificationRecord,
  'eventKey' | 'category' | 'kind' | 'title' | 'message' | 'createdAt'
> & { target?: NotificationTarget | null; readAt?: number | null }

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const BATCH_CHUNK_SIZE = 500
const visible = () => and(isNull(table.dismissedAt), gt(table.createdAt, Date.now() - RETENTION_MS))
const notifyChanged = () =>
  notifyDataApiDataChange([
    { endpoint: '/notifications', kind: 'membership' },
    { endpoint: '/notifications/unread-count' },
    { endpoint: '/notifications/:id' }
  ])

class NotificationRecordService {
  private get db() {
    return application.get('DbService').getDb()
  }

  create(input: CreateNotificationRecordInput): NotificationRecord | null {
    const record = this.createTx(this.db, input)
    if (record) notifyChanged()
    return record
  }

  /** Keep the consumption tombstone after dismissal or history expiry, including suppressed outcomes. */
  consumeTaskResult(eventKey: string, input: CreateNotificationRecordInput | null): NotificationRecord | null {
    const record = application.get('DbService').withWriteTx((tx) => {
      const consumed = tx
        .insert(appStateTable)
        .values({ key: `notification:consumed:${eventKey}`, value: true })
        .onConflictDoNothing()
        .returning({ key: appStateTable.key })
        .get()
      return consumed && input ? this.createTx(tx, input) : null
    })
    if (record) notifyChanged()
    return record
  }

  private createTx(db: DbOrTx, input: CreateNotificationRecordInput): NotificationRecord | null {
    if (input.createdAt <= Date.now() - RETENTION_MS) return null
    const insert = db.insert(table).values({ ...input, target: input.target ?? null })
    const write =
      input.category === 'official' && input.kind === 'announcement'
        ? insert.onConflictDoUpdate({
            target: table.eventKey,
            set: { title: input.title, message: input.message, target: input.target ?? null },
            setWhere: and(
              eq(table.category, 'official'),
              eq(table.kind, 'announcement'),
              or(
                ne(table.title, input.title),
                ne(table.message, input.message),
                sql`${table.target} IS NOT ${JSON.stringify(input.target ?? null)}`
              )
            )
          })
        : insert.onConflictDoNothing({ target: table.eventKey })
    const record = write.returning().get()
    return record ?? null
  }

  getById(id: string): NotificationRecord | null {
    return (
      this.db
        .select()
        .from(table)
        .where(and(eq(table.id, id), visible()))
        .get() ?? null
    )
  }

  list(query: Partial<ListNotificationsQuery> = {}): NotificationPage {
    const { category, cursor: rawCursor, limit } = ListNotificationsQuerySchema.parse(query)
    const ordering = keysetOrdering(table.createdAt, table.id, { major: 'desc', tie: 'desc' })
    const cursor = decodeListCursor(rawCursor, asNumericKey, 'notifications')
    const rows = this.db
      .select()
      .from(table)
      .where(
        and(visible(), category ? eq(table.category, category) : undefined, cursor ? ordering.where(cursor) : undefined)
      )
      .orderBy(...ordering.orderBy)
      .limit(limit + 1)
      .all()
    const items = rows.slice(0, limit)
    const last = items.at(-1)
    return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : undefined }
  }

  unreadCount(): number {
    return this.db
      .select({ count: count() })
      .from(table)
      .where(and(visible(), isNull(table.readAt)))
      .get()!.count
  }

  markRead(id: string): void {
    const { changes } = this.db
      .update(table)
      .set({ readAt: Date.now() })
      .where(and(eq(table.id, id), visible(), isNull(table.readAt)))
      .run()
    if (changes) notifyChanged()
  }

  markAllRead(): void {
    const { changes } = this.db
      .update(table)
      .set({ readAt: Date.now() })
      .where(and(visible(), isNull(table.readAt)))
      .run()
    if (changes) notifyChanged()
  }

  markManyRead(ids: readonly string[]): void {
    this.updateManyByIds(
      ids,
      (tx, chunk, now) =>
        tx
          .update(table)
          .set({ readAt: now })
          .where(and(inArray(table.id, chunk), visible(), isNull(table.readAt)))
          .run().changes
    )
  }

  markConversationRead({ conversationType, conversationId }: ConversationNavigationTarget): void {
    const { changes } = this.db
      .update(table)
      .set({ readAt: Date.now() })
      .where(
        and(
          visible(),
          isNull(table.readAt),
          sql`json_extract(${table.target}, '$.kind') = 'conversation'`,
          sql`json_extract(${table.target}, '$.conversationType') = ${conversationType}`,
          sql`json_extract(${table.target}, '$.conversationId') = ${conversationId}`
        )
      )
      .run()
    if (changes) notifyChanged()
  }

  dismiss(id: string): void {
    const { changes } = this.db
      .update(table)
      .set({ dismissedAt: Date.now() })
      .where(and(eq(table.id, id), visible()))
      .run()
    if (changes) notifyChanged()
  }

  dismissMany(ids: readonly string[]): void {
    this.updateManyByIds(
      ids,
      (tx, chunk, now) =>
        tx
          .update(table)
          .set({ dismissedAt: now })
          .where(and(inArray(table.id, chunk), visible()))
          .run().changes
    )
  }

  private updateManyByIds(
    ids: readonly string[],
    updateChunk: (tx: DbOrTx, chunk: string[], now: number) => number
  ): void {
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return
    const now = Date.now()
    const changes = application.get('DbService').withWriteTx((tx) => {
      let total = 0
      for (let i = 0; i < uniqueIds.length; i += BATCH_CHUNK_SIZE) {
        total += updateChunk(tx, uniqueIds.slice(i, i + BATCH_CHUNK_SIZE), now)
      }
      return total
    })
    if (changes) notifyChanged()
  }

  purgeExpired(now = Date.now()): void {
    if (
      this.db
        .delete(table)
        .where(lte(table.createdAt, now - RETENTION_MS))
        .run().changes
    )
      notifyChanged()
  }
}

export const notificationRecordService = new NotificationRecordService()
